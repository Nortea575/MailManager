import { convert } from 'html-to-text';
import { MailError } from '../main/adapter';
import type { AdapterSearchResult, MailAdapter } from '../main/adapter';
import { inboxFolderId, searchLimit } from '../shared/mail';
import type { MailAddress, MailFolder, MailSearchFilters, MessageHeader } from '../shared/mail';

type OutlookReader = Pick<MailAdapter, 'listFolders' | 'search' | 'readMessage'>;
type FolderKind = MailFolder['kind'];

interface GraphPage<T> {
  value: T[];
  '@odata.nextLink'?: string;
}

interface GraphFolder {
  id: string;
  displayName: string;
  childFolderCount: number;
  '@odata.type'?: string;
}

interface GraphRecipient {
  emailAddress?: { address?: string; name?: string };
}

interface GraphMessage {
  id: string;
  subject?: string;
  from?: GraphRecipient;
  receivedDateTime: string;
  isRead: boolean;
  hasAttachments: boolean;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  toRecipients?: GraphRecipient[];
  ccRecipients?: GraphRecipient[];
  replyTo?: GraphRecipient[];
  internetMessageId?: string;
  conversationId?: string;
}

const graphOrigin = 'https://graph.microsoft.com';
const graphBase = graphOrigin + '/v1.0/';
const knownFolders: [string, FolderKind][] = [
  ['inbox', 'inbox'], ['archive', 'archive'], ['sentitems', 'sent'],
  ['drafts', 'drafts'], ['junkemail', 'junk'], ['deleteditems', 'trash'],
];
const folderFields = 'id,displayName,childFolderCount';
const messageFields = 'id,subject,from,receivedDateTime,isRead,hasAttachments,bodyPreview';
const invalidResponse = 'Outlook 返回的邮箱数据无法读取。';
const searchWindow = 1000;

async function graphGet<T>(accessToken: string, path: string, plainText = false): Promise<T> {
  let response: Response;
  try {
    const url = new URL(path, graphBase);
    if (url.origin !== graphOrigin || url.username || url.password
      || !(url.pathname === '/v1.0/me' || url.pathname.startsWith('/v1.0/me/'))) {
      throw new Error('Unexpected Graph endpoint');
    }
    response = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: 'Bearer ' + accessToken,
        Prefer: plainText ? 'IdType="ImmutableId", outlook.body-content-type="text"' : 'IdType="ImmutableId"',
      },
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new MailError('network', '暂时无法读取 Outlook，请稍后重试。');
  }
  if (!response.ok) {
    if (response.status === 404) throw new MailError('missing', 'Outlook 中找不到此邮件或文件夹。');
    if (response.status === 401 || response.status === 403) {
      throw new MailError('auth', 'Outlook 的 Dot 只读授权不可用，请检查账号授权。');
    }
    throw new MailError('network', 'Outlook 暂时无法完成读取，请稍后重试。');
  }
  try {
    return await response.json() as T;
  } catch {
    throw new MailError('network', invalidResponse);
  }
}

export async function outlookIdentity(accessToken: string): Promise<string[]> {
  const profile = await graphGet<{ mail?: string; userPrincipalName?: string }>(accessToken, 'me?$select=mail,userPrincipalName');
  return [profile.mail, profile.userPrincipalName].filter((address): address is string => typeof address === 'string' && !!address);
}

function graphAddress(recipient?: GraphRecipient): MailAddress | undefined {
  const address = recipient?.emailAddress?.address;
  if (!address) return undefined;
  return { address, name: recipient.emailAddress?.name };
}

async function outlookFolders(token: string): Promise<MailFolder[]> {
  const special = new Map<string, FolderKind>();
  for (const [alias, kind] of knownFolders) {
    try {
      const folder = await graphGet<GraphFolder>(token, 'me/mailFolders/' + alias + '?$select=id');
      if (!folder.id) throw new MailError('network', invalidResponse);
      special.set(folder.id, kind);
    } catch (error) {
      if (!(error instanceof MailError && error.code === 'missing')) throw error;
    }
  }

  const folders = new Map<string, MailFolder>();
  const toVisit = [{ path: 'me/mailFolders?$select=' + folderFields + '&$top=100', parent: '' }];
  for (const { path, parent } of toVisit) {
    let next: string | undefined = path;
    while (next) {
      const page: GraphPage<GraphFolder> = await graphGet<GraphPage<GraphFolder>>(token, next);
      if (!Array.isArray(page.value)) throw new MailError('network', invalidResponse);
      for (const folder of page.value) {
        if (folders.has(folder.id) || folder['@odata.type'] === '#microsoft.graph.mailSearchFolder') continue;
        const kind = special.get(folder.id) ?? 'custom';
        const name = kind === 'inbox' ? '收件箱' : parent + folder.displayName;
        folders.set(folder.id, {
          id: folder.id, name, kind, canMoveFrom: false, canMoveTo: false,
        });
        if (folder.childFolderCount) {
          toVisit.push({
            path: 'me/mailFolders/' + encodeURIComponent(folder.id) + '/childFolders?$select=' + folderFields + '&$top=100',
            parent: name + ' / ',
          });
        }
      }
      next = page['@odata.nextLink'];
    }
  }
  return [...folders.values()].sort((a, b) => Number(b.kind === 'inbox') - Number(a.kind === 'inbox') || a.name.localeCompare(b.name));
}

function graphSearch(filters: MailSearchFilters): URLSearchParams {
  const params = new URLSearchParams({ $select: messageFields, $top: '50' });
  // Only literal words can become KQL values. The returned metadata is checked against the full user input.
  const property = (field: 'from' | 'subject', value: string | undefined) =>
    (value?.normalize('NFKC').match(/[\p{L}\p{N}@._+-]+/gu) ?? []).map(word => field + ':' + word).join(' AND ');
  const sender = property('from', filters.sender);
  const subject = property('subject', filters.subject);
  const keyword = filters.keyword ? property('subject', filters.keyword) : '';
  const query = [sender, subject, keyword && '(' + keyword.replace(/subject:/gu, 'from:') + ' OR ' + keyword + ')']
    .filter(Boolean).join(' AND ');
  if (query) params.set('$search', '"' + query + '"');
  else {
    const bounds: string[] = [];
    if (filters.since) bounds.push('receivedDateTime ge ' + new Date(filters.since).toISOString());
    if (filters.before) bounds.push('receivedDateTime lt ' + new Date(filters.before).toISOString());
    if (bounds.length && filters.read !== 'all') bounds.push('isRead eq ' + String(filters.read === 'read'));
    if (bounds.length) params.set('$filter', bounds.join(' and '));
    params.set('$orderby', 'receivedDateTime desc');
  }
  return params;
}

async function searchFolder(
  token: string, folder: MailFolder, filters: MailSearchFilters, limit: number,
): Promise<{ messages: MessageHeader[]; limited: boolean }> {
  const since = filters.since ? Date.parse(filters.since) : -Infinity;
  const before = filters.before ? Date.parse(filters.before) : Infinity;
  const query = graphSearch(filters);
  const rankedBySentTime = query.has('$search');
  let next: string | undefined = 'me/mailFolders/' + encodeURIComponent(folder.id) + '/messages?' + query;
  const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
  const senderTerm = normalize(filters.sender ?? '');
  const subjectTerm = normalize(filters.subject ?? '');
  const keywordTerm = normalize(filters.keyword ?? '');
  const knownIds = new Set<string>();
  const messages: MessageHeader[] = [];
  let scanned = 0;

  while (next && scanned < searchWindow && (rankedBySentTime || messages.length <= limit)) {
    const page: GraphPage<GraphMessage> = await graphGet<GraphPage<GraphMessage>>(token, next);
    if (!Array.isArray(page.value)) throw new MailError('network', invalidResponse);
    for (const message of page.value) {
      if (++scanned > searchWindow) break;
      const receivedAt = Date.parse(message.receivedDateTime);
      if (!message.id || !Number.isFinite(receivedAt) || typeof message.isRead !== 'boolean') {
        throw new MailError('network', invalidResponse);
      }
      if (knownIds.has(message.id)) continue;
      knownIds.add(message.id);
      if (receivedAt < since || receivedAt >= before) continue;
      if (filters.read !== 'all' && message.isRead !== (filters.read === 'read')) continue;
      const sender = graphAddress(message.from) ?? { name: '未知发件人', address: '' };
      const from = normalize(sender.address + ' ' + (sender.name ?? ''));
      const subject = normalize(message.subject ?? '');
      if (!from.includes(senderTerm) || !subject.includes(subjectTerm)
        || (!from.includes(keywordTerm) && !subject.includes(keywordTerm))) continue;
      messages.push({
        id: message.id, sender, subject: message.subject ?? '', receivedAt: new Date(receivedAt).toISOString(),
        unread: !message.isRead, hasAttachments: message.hasAttachments, folderId: folder.id, folder: folder.name,
        preview: message.bodyPreview,
      });
    }
    next = page['@odata.nextLink'];
  }
  messages.sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
  return {
    messages: messages.slice(0, limit),
    limited: messages.length > limit || !!next || (rankedBySentTime && scanned >= searchWindow),
  };
}

export function createOutlookReader(getToken: () => Promise<string>): OutlookReader {
  return {
    async listFolders() {
      return outlookFolders(await getToken());
    },

    async search(filters, folder, limit) {
      const token = await getToken();
      const folders = folder ? [folder] : (await outlookFolders(token)).filter(
        item => item.kind !== 'junk' && item.kind !== 'trash',
      );
      const cap = Math.min(limit, searchLimit);
      const result: AdapterSearchResult = { messages: [], checkedFolders: [], notCheckedFolders: [], limited: false };
      for (const item of folders) {
        try {
          const { messages, limited } = await searchFolder(token, item, filters, cap);
          const combined = result.messages.concat(messages).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
          result.messages = combined.slice(0, cap);
          result.limited ||= limited || combined.length > cap;
          result.checkedFolders.push(item.name);
        } catch (error) {
          result.notCheckedFolders.push(item.name);
          result.error ??= error instanceof MailError ? error.message : invalidResponse;
        }
      }
      return result;
    },

    async readMessage(id, folderId) {
      const token = await getToken();
      const paths = folderId && folderId !== inboxFolderId
        ? 'me/mailFolders/' + encodeURIComponent(folderId) + '/messages/' : 'me/messages/';
      const message = await graphGet<GraphMessage>(token,
        paths + encodeURIComponent(id) + '?$select=body,toRecipients,ccRecipients,replyTo,internetMessageId,conversationId', true);
      const content = message.body?.content ?? '';
      return {
        text: message.body?.contentType?.toLowerCase() === 'html' ? convert(content, {
          wordwrap: false,
          selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { ignoreHref: true } }],
        }) : content,
        attachments: [],
        recipients: [...(message.toRecipients ?? []), ...(message.ccRecipients ?? [])]
          .map(graphAddress).filter((address): address is MailAddress => !!address),
        replyTo: (message.replyTo ?? []).map(graphAddress).filter((address): address is MailAddress => !!address),
        messageId: message.internetMessageId,
        threadId: message.conversationId,
      };
    },
  };
}
