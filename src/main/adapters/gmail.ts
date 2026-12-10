import { domainToUnicode } from 'node:url';
import libmime from 'libmime';
import type { EmailAddress } from 'mailparser';
import addressparser from 'nodemailer/lib/addressparser';
import { parseHeaderValue } from 'nodemailer/lib/mime-funcs';
import { inboxFolder, searchLimit, type MailAddress, type MailFolder, type MailSearchFilters, type MessageHeader } from '../../shared/mail';
import { inboxSeedLimit, MailError, type AdapterSearchResult, type MailAdapter } from '../adapter';
import { readMimeBody, selectMimeParts, type MimePart } from '../mime-parts';

const gmailApi = 'https://gmail.googleapis.com/gmail/v1/users/me/';
const sendUnknown = '未能确认 Gmail 是否已发送邮件。重试前请先检查 Gmail 的已发送邮件。';
const allMail: MailFolder = { id: 'gmail:all', name: '全部邮件', kind: 'all', canMoveFrom: false, canMoveTo: false };
const systemFolders: MailFolder[] = [
  inboxFolder,
  { id: 'SENT', name: '已发送', kind: 'sent', canMoveFrom: false, canMoveTo: false },
  { id: 'DRAFT', name: '草稿', kind: 'drafts', canMoveFrom: false, canMoveTo: false },
  { id: 'SPAM', name: '垃圾邮件', kind: 'junk', canMoveFrom: false, canMoveTo: false },
  { id: 'TRASH', name: '废纸篓', kind: 'trash', canMoveFrom: false, canMoveTo: false },
];
const spamAndTrash = new Set(['SPAM', 'TRASH']);
const encodedWord = /=\?[^?]+\?[bq]\?[^?]*\?=/iu;

interface GmailHeader {
  name: string;
  value: string;
}

interface GmailPartBody {
  size?: number;
  attachmentId?: string;
  data?: string;
}

interface GmailPart {
  partId?: string;
  filename?: string;
  mimeType: string;
  headers?: GmailHeader[];
  body?: GmailPartBody;
  parts?: GmailPart[];
}

interface GmailMessage {
  id: string;
  threadId: string;
  labelIds?: string[];
  internalDate?: string;
  snippet?: string;
  sizeEstimate?: number;
  payload?: GmailPart;
}

interface GmailMessagePage {
  messages?: { id: string }[];
  nextPageToken?: string;
}

interface GmailHistoryChange {
  message: { id: string; labelIds?: string[] };
  labelIds?: string[];
}

interface GmailHistoryPage {
  historyId?: string;
  history?: {
    messagesAdded?: GmailHistoryChange[];
    messagesDeleted?: GmailHistoryChange[];
    labelsAdded?: GmailHistoryChange[];
    labelsRemoved?: GmailHistoryChange[];
  }[];
  nextPageToken?: string;
}

interface GmailLabel {
  id: string;
  name: string;
  type: 'system' | 'user';
}

async function gmailResponse(accessToken: string, path: string, body?: object): Promise<Response> {
  const sending = path === 'messages/send';
  let response: Response;
  try {
    response = await fetch(`${gmailApi}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: body
        ? { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' }
        : { Authorization: `Bearer ${accessToken}` },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new MailError('network', sending ? sendUnknown : '无法连接 Gmail，请稍后重试。');
  }

  if (!response.ok) {
    if (response.status === 404) throw new MailError('missing', 'Gmail 中找不到指定的邮件、附件或标签。');
    if (response.status === 401) throw new MailError('auth', 'Gmail 授权已失效，请重新授权。');
    if (response.status === 403) {
      const result = await response.json().catch(() => undefined) as
        { error?: { errors?: { reason?: string }[] } } | undefined;
      const reason = result?.error?.errors?.[0]?.reason;
      if (reason === 'accessNotConfigured') {
        throw new MailError('config', '请在配置此客户端的 Google Cloud 项目中启用 Gmail API。');
      }
      if (reason === 'insufficientPermissions') {
        throw new MailError('auth', '当前 Gmail 授权缺少邮件权限，请重新授权。');
      }
      if (reason === 'forbidden') throw new MailError('auth', 'Gmail 拒绝了邮箱访问，请检查授权。');
    }
    if (sending && response.status >= 500) throw new MailError('send', sendUnknown);
    if (sending) throw new MailError('send', 'Gmail 拒绝发送邮件，请检查收件地址和附件大小。');
    if (body && response.status === 400) throw new MailError('invalid', 'Gmail 无法对这封邮件执行所选的操作。');
    throw new MailError('network', 'Gmail 暂时无法完成访问，请稍后重试。');
  }

  return response;
}

async function gmailRequest<T>(accessToken: string, path: string, body?: object): Promise<T> {
  const response = await gmailResponse(accessToken, path, body);
  try {
    return await response.json() as T;
  } catch {
    throw new MailError('network', path === 'messages/send' ? sendUnknown : 'Gmail 返回的响应无法读取，请稍后重试。');
  }
}

export async function getGmailAddress(accessToken: string): Promise<string> {
  const { emailAddress } = await gmailRequest<{ emailAddress?: string }>(accessToken, 'profile?fields=emailAddress');
  if (!emailAddress) throw new MailError('auth', 'Gmail 未返回已授权的邮箱地址。');
  return emailAddress;
}

async function listGmailFolders(accessToken: string): Promise<MailFolder[]> {
  const { labels = [] } = await gmailRequest<{ labels?: GmailLabel[] }>(accessToken, 'labels?fields=labels(id,name,type)');
  const ids = new Set(labels.map(({ id }) => id));
  const custom = labels.filter(({ type }) => type === 'user')
    .map(({ id, name }): MailFolder => ({ id, name, kind: 'custom', canMoveFrom: true, canMoveTo: true }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  return [...systemFolders.filter(({ id }) => ids.has(id)), allMail, ...custom];
}

async function* messageIdPages(
  accessToken: string, query: string, labelId: string | undefined, limit: number, pageSize = 500,
) {
  const seenIds = new Set<string>();
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  while (seenIds.size < limit) {
    const params = new URLSearchParams({
      maxResults: String(Math.min(limit - seenIds.size, pageSize)),
      fields: 'messages(id),nextPageToken',
    });
    if (query) params.set('q', query);
    if (labelId) params.set('labelIds', labelId);
    if (labelId && spamAndTrash.has(labelId)) params.set('includeSpamTrash', 'true');
    if (pageToken) params.set('pageToken', pageToken);
    const page = await gmailRequest<GmailMessagePage>(accessToken, `messages?${params}`);
    const ids: string[] = [];
    for (const { id } of page.messages ?? []) {
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      ids.push(id);
    }
    pageToken = page.nextPageToken;
    if (pageToken && seenIds.size < limit) {
      if (seenTokens.has(pageToken)) throw new MailError('network', 'Gmail 返回了重复的邮件列表分页标记。');
      seenTokens.add(pageToken);
    }
    yield { ids, more: Boolean(pageToken) };
    if (!pageToken) break;
  }
}

async function listMessageIds(accessToken: string, query: string, labelId: string | undefined, limit: number) {
  const ids: string[] = [];
  let more = false;
  for await (const page of messageIdPages(accessToken, query, labelId, limit)) {
    ids.push(...page.ids);
    more = page.more;
  }
  return { ids, more };
}

const parsedHeaderNames = new Set(['from', 'subject', 'to', 'cc', 'reply-to', 'message-id', 'references', 'date']);

async function parseHeaders(part?: GmailPart) {
  const { simpleParser } = require('mailparser') as typeof import('mailparser');
  const source = (part?.headers ?? [])
    .filter(({ name }) => parsedHeaderNames.has(name.toLowerCase()))
    .map(({ name, value }) => `${name}: ${value.replace(/[\r\n]+[ \t]*/g, ' ')}`)
    .join('\r\n');
  return simpleParser(`${source}\r\n\r\n`);
}

function addresses(values: EmailAddress[]): MailAddress[] {
  return values.flatMap(({ address, name, group }) => group
    ? addresses(group)
    : address ? [{ address, name: name || undefined }] : []);
}

function header(part: GmailPart | undefined, name: string) {
  return part?.headers?.find((value) => value.name.toLowerCase() === name)?.value ?? '';
}

function unfoldedHeader(part: GmailPart | undefined, name: string): string {
  return header(part, name).replace(/[\r\n]+[ \t]*/g, ' ').trim();
}

function decodedWords(value: string): string {
  try {
    return libmime.decodeWords(value);
  } catch {
    return value;
  }
}

function summarySender(part: GmailPart | undefined): MailAddress {
  for (const { name, address: raw } of addressparser(unfoldedHeader(part, 'from'), { flatten: true })) {
    const address = decodedWords(raw);
    // Decoded display names remain names. Accept an encoded address only when it decodes to a single addr-spec.
    if (!address || (encodedWord.test(raw) && (!/^[^\s@]+@[^\s@]+$/u.test(address) || address.includes('=?')))) continue;
    const at = address.lastIndexOf('@');
    const domain = address.slice(at + 1);
    return {
      address: domain.startsWith('xn--') ? address.slice(0, at + 1) + (domainToUnicode(domain) || domain) : address,
      name: name.trim() ? decodedWords(name.trim()) : undefined,
    };
  }
  return { address: '' };
}

function mimePart(part: GmailPart): MimePart<GmailPart> {
  const contentType = part.mimeType.toLowerCase();
  const type = parseHeaderValue(header(part, 'content-type'));
  const disposition = parseHeaderValue(header(part, 'content-disposition'));
  const name = part.filename || disposition.params.filename || type.params.name;
  return {
    source: part,
    file: {
      id: `part:${part.partId ?? ''}`,
      name: name || (contentType === 'message/rfc822' ? '邮件.eml' : '附件'),
      contentType,
      size: part.body?.size ?? null,
    },
    explicitAttachment: Boolean(name) || disposition.value.toLowerCase() === 'attachment',
    contentId: header(part, 'content-id') || undefined,
    relatedStart: type.params.start,
    children: contentType.startsWith('multipart/') ? (part.parts ?? []).map(mimePart) : [],
  };
}

async function partData(accessToken: string, messageId: string, part: GmailPart) {
  const body = part.body;
  if (body?.attachmentId) {
    const id = encodeURIComponent(body.attachmentId);
    const result = await gmailRequest<GmailPartBody>(accessToken, `messages/${encodeURIComponent(messageId)}/attachments/${id}`);
    return result.data ?? '';
  }
  return body?.data ?? '';
}

async function partContent(accessToken: string, messageId: string, part: GmailPart) {
  return Buffer.from(await partData(accessToken, messageId, part), 'base64url');
}

function decodeText(content: Buffer, part: GmailPart) {
  const charset = parseHeaderValue(header(part, 'content-type')).params.charset || 'utf-8';
  try {
    return new TextDecoder(charset).decode(content);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return content.toString('utf8');
  }
}

function searchPhrase(input: string) {
  const phrase = input.normalize('NFKC').replace(/["\\()[\]{}|:\p{C}]/gu, ' ').trim().replace(/\s+/gu, ' ');
  if (!phrase) throw new MailError('invalid', 'Gmail 搜索条件需要包含邮箱地址、姓名或主题文字。');
  return `"${phrase}"`;
}

interface MessageHeaderScope {
  folder: MailFolder | null;
  possibleFolders?: MailFolder[];
  read: MailSearchFilters['read'];
  since?: number;
  before?: number;
}

function mimeMetadata(depth: number): string {
  const fields = 'mimeType,filename,headers';
  return depth ? `${fields},parts(${mimeMetadata(depth - 1)})` : fields;
}

function gmailHistoryId(id: string | undefined): string {
  if (!id || !/^[1-9]\d*$/u.test(id)) throw new MailError('network', 'Gmail 未返回有效的收件箱同步位置。');
  return id;
}

async function readInboxHistory(accessToken: string, startHistoryId: string) {
  const changed = new Set<string>();
  const relabeled = new Set<string>();
  const deleted = new Set<string>();
  const tokens = new Set<string>();
  const params = new URLSearchParams({
    startHistoryId, maxResults: '500',
    fields: 'historyId,nextPageToken,history(messagesAdded(message(id,labelIds)),messagesDeleted(message(id)),labelsAdded(message(id),labelIds),labelsRemoved(message(id),labelIds))',
  });
  for (;;) {
    // Label-filtered history can omit changes that removed the INBOX label.
    const page = await gmailRequest<GmailHistoryPage>(accessToken, `history?${params}`);
    for (const history of page.history ?? []) {
      for (const { message } of history.messagesAdded ?? []) {
        if (!message.labelIds || message.labelIds.includes(inboxFolder.id)) changed.add(message.id);
      }
      for (const { message, labelIds } of [...(history.labelsAdded ?? []), ...(history.labelsRemoved ?? [])]) {
        if (labelIds?.some(label => label === inboxFolder.id || spamAndTrash.has(label))) {
          changed.add(message.id);
        } else if (labelIds?.includes('UNREAD')) {
          relabeled.add(message.id);
        }
      }
      for (const { message } of history.messagesDeleted ?? []) deleted.add(message.id);
    }
    if (!page.nextPageToken) {
      const historyId = gmailHistoryId(page.historyId);
      if (BigInt(historyId) < BigInt(startHistoryId)) {
        throw new MailError('network', 'Gmail 返回的收件箱同步位置早于本地记录。');
      }
      return { historyId, changed, relabeled, deleted };
    }
    if (tokens.has(page.nextPageToken)) throw new MailError('network', 'Gmail 返回了重复的收件箱变更分页标记。');
    tokens.add(page.nextPageToken);
    params.set('pageToken', page.nextPageToken);
  }
}

async function messageHeaders(
  accessToken: string, ids: string[], attachedIds: ReadonlySet<string> | undefined,
  { folder, possibleFolders, read, since, before }: MessageHeaderScope,
): Promise<MessageHeader[]> {
  const labelId = folder && folder.kind !== 'all' ? folder.id : undefined;
  const messages: MessageHeader[] = [];
  const params = attachedIds ? new URLSearchParams({
    format: 'metadata', fields: 'id,labelIds,internalDate,snippet,sizeEstimate,payload(headers)',
  }) : new URLSearchParams({
    format: 'full', fields: `id,labelIds,internalDate,snippet,sizeEstimate,payload(${mimeMetadata(8)})`,
  });
  if (attachedIds) for (const name of ['From', 'Subject', 'Date']) params.append('metadataHeaders', name);

  for (let offset = 0; offset < ids.length; offset += 8) {
    const batch = await Promise.all(ids.slice(offset, offset + 8).map(async (id): Promise<MessageHeader | null> => {
      const message = await gmailRequest<GmailMessage>(accessToken, `messages/${encodeURIComponent(id)}?${params}`)
        .catch((error: unknown) => {
          if (error instanceof MailError && error.code === 'missing') return null;
          throw error;
        });
      if (!message) return null;
      const labels = message.labelIds ?? [];
      if (labelId && !labels.includes(labelId)) return null;
      if ((!labelId || !spamAndTrash.has(labelId)) && labels.some((label) => spamAndTrash.has(label))) return null;

      const unread = labels.includes('UNREAD');
      if ((read === 'read' && unread) || (read === 'unread' && !unread)) return null;
      const dateHeader = unfoldedHeader(message.payload, 'date');
      const parsedDate = Date.parse(dateHeader);
      const received = message.internalDate ? Number(message.internalDate) : dateHeader ?
        Number.isNaN(parsedDate) ? Date.now() : parsedDate : NaN;
      if (!Number.isFinite(received)) {
        throw new MailError('network', 'Gmail 返回的邮件缺少有效收件时间。');
      }
      if ((since !== undefined && received < since) || (before !== undefined && received >= before)) return null;

      const location = folder ?? possibleFolders?.find(({ id }) => labels.includes(id)) ?? allMail;
      const size = message.sizeEstimate;
      return {
        id,
        sender: summarySender(message.payload),
        subject: decodedWords(unfoldedHeader(message.payload, 'subject')),
        receivedAt: new Date(received).toISOString(),
        unread,
        hasAttachments: attachedIds ? attachedIds.has(id) : Boolean(message.payload && selectMimeParts(mimePart(message.payload)).attachments.length),
        folder: location.name,
        folderId: location.id,
        preview: message.snippet,
        ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
      };
    }));
    for (const message of batch) if (message) messages.push(message);
  }
  return messages;
}

async function findMessages(
  accessToken: string,
  filters: MailSearchFilters,
  folder: MailFolder | null,
  limit: number,
): Promise<AdapterSearchResult> {
  const coverage = { checkedFolders: [(folder ?? allMail).name], notCheckedFolders: [] };
  if (limit <= 0) return { ...coverage, messages: [], limited: false };

  const terms: string[] = [];
  if (filters.sender) terms.push(`from:${searchPhrase(filters.sender)}`);
  if (filters.subject) terms.push(`subject:${searchPhrase(filters.subject)}`);
  if (filters.keyword) {
    const keyword = searchPhrase(filters.keyword);
    terms.push(`{from:${keyword} subject:${keyword}}`);
  }
  const since = filters.since ? Date.parse(filters.since) : undefined;
  const before = filters.before ? Date.parse(filters.before) : undefined;
  if (since !== undefined) terms.push(`after:${Math.floor((since - 1) / 1000)}`);
  if (before !== undefined) terms.push(`before:${Math.ceil(before / 1000)}`);
  if (filters.read !== 'all') terms.push(`is:${filters.read}`);

  const query = terms.join(' ');
  const labelId = folder && folder.kind !== 'all' ? folder.id : undefined;
  const { ids, more } = await listMessageIds(accessToken, query, labelId, limit);
  if (!ids.length) return { ...coverage, messages: [], limited: more };

  const [attachments, possibleFolders] = await Promise.all([
    listMessageIds(accessToken, [...terms, 'has:attachment'].join(' '), labelId, ids.length),
    folder ? Promise.resolve([]) : listGmailFolders(accessToken),
  ]);
  const messages = await messageHeaders(accessToken, ids, new Set(attachments.ids), {
    folder, possibleFolders, read: filters.read, since, before,
  });
  return { ...coverage, messages, limited: more };
}

export function createGmailAdapter(getAccessToken: () => Promise<string>): MailAdapter {
  const modify = (accessToken: string, id: string, labels: { addLabelIds?: string[]; removeLabelIds?: string[] }) =>
    gmailRequest(accessToken, `messages/${encodeURIComponent(id)}/modify?fields=id`, labels);
  const listFolder: MailAdapter['listFolder'] = async (folder, since, limit) => {
    const result = await findMessages(await getAccessToken(), { since: since.toISOString(), read: 'all' }, folder, limit);
    return result.messages;
  };

  return {
    async test() {
      await getGmailAddress(await getAccessToken());
    },

    listInbox(since, limit) {
      return listFolder(inboxFolder, since, limit);
    },

    async listFolders() {
      return listGmailFolders(await getAccessToken());
    },

    listFolder,

    async scanFolder(folder, onBatch) {
      const accessToken = await getAccessToken();
      const labelId = folder.kind === 'all' ? undefined : folder.id;
      const attachedIds = new Set<string>();
      for await (const { ids } of messageIdPages(accessToken, 'has:attachment', labelId, Infinity)) {
        for (const id of ids) attachedIds.add(id);
      }
      for await (const { ids } of messageIdPages(accessToken, '', labelId, Infinity, 100)) {
        const headers = await messageHeaders(accessToken, ids, attachedIds, { folder, read: 'all' });
        if (headers.length) onBatch(headers);
      }
    },

    async syncInbox(state, onBatch) {
      const accessToken = await getAccessToken();
      const old = state.cursor?.kind === 'gmail' ? state.cursor : undefined;
      const history = old && await readInboxHistory(accessToken, old.historyId).catch((error: unknown) => {
        if (error instanceof MailError && error.code === 'missing') return undefined;
        throw error;
      });
      if (!history) {
        // Checkpoint before listing so the next pass can replay changes made during the scan.
        const profile = await gmailRequest<{ historyId?: string }>(accessToken, 'profile?fields=historyId');
        const historyId = gmailHistoryId(profile.historyId);
        // An expired cursor requires rebuilding the index to remove messages that left INBOX.
        const full = state.fullySynced || Boolean(old);
        let more = false;
        for await (const page of messageIdPages(accessToken, '', inboxFolder.id, full ? Infinity : inboxSeedLimit, 100)) {
          more = page.more;
          onBatch({ headers: await messageHeaders(accessToken, page.ids, undefined, { folder: inboxFolder, read: 'all' }) });
        }
        return { cursor: { kind: 'gmail', historyId }, replace: true, fullySynced: !more };
      }

      for (const id of history.relabeled) if (state.contains(id)) history.changed.add(id);
      for (const id of history.deleted) history.changed.delete(id);
      if (history.deleted.size) onBatch({ removed: [...history.deleted] });
      const ids = [...history.changed];
      for (let offset = 0; offset < ids.length; offset += 100) {
        const batch = ids.slice(offset, offset + 100);
        const headers = await messageHeaders(accessToken, batch, undefined, { folder: inboxFolder, read: 'all' });
        const indexed = new Set(headers.map(({ id }) => id));
        onBatch({ headers, removed: batch.filter(id => !indexed.has(id)) });
      }
      return { cursor: { kind: 'gmail', historyId: history.historyId }, replace: false, fullySynced: state.fullySynced };
    },

    async search(filters, folder, limit) {
      return findMessages(await getAccessToken(), filters, folder, Math.min(limit, searchLimit));
    },

    async setRead(_folderId, id, read) {
      await modify(await getAccessToken(), id, read ? { removeLabelIds: ['UNREAD'] } : { addLabelIds: ['UNREAD'] });
    },

    async markInboxRead(ids, onBatch) {
      const accessToken = await getAccessToken();
      for (let offset = 0; offset < ids.length; offset += 1000) {
        const batch = ids.slice(offset, offset + 1000);
        let error: string | undefined;
        try {
          await gmailResponse(accessToken, 'messages/batchModify', { ids: batch, removeLabelIds: ['UNREAD'] });
        } catch (failure) {
          if (!(failure instanceof MailError) || (failure.code !== 'invalid' && failure.code !== 'missing')) throw failure;
          error = failure.message;
        }
        onBatch(batch.map(id => error ? { id, error } : { id }));
      }
    },

    async archive(_folderId, id) {
      await modify(await getAccessToken(), id, { removeLabelIds: [inboxFolder.id] });
    },

    async move(folderId, id, targetFolderId) {
      if (folderId === targetFolderId) return;
      const accessToken = await getAccessToken();
      const folders = await listGmailFolders(accessToken);
      const source = folders.find(({ id }) => id === folderId);
      const target = folders.find(({ id }) => id === targetFolderId);
      if (!source?.canMoveFrom || !target?.canMoveTo) {
        throw new MailError('invalid', 'Gmail 仅支持在收件箱和自建标签之间移动邮件。');
      }
      await modify(accessToken, id, { addLabelIds: [targetFolderId], removeLabelIds: [folderId] });
    },

    async readMessage(id, _folderId, formatHtml) {
      const accessToken = await getAccessToken();
      const message = await gmailRequest<GmailMessage>(accessToken, `messages/${encodeURIComponent(id)}?format=full`);
      const parsed = await parseHeaders(message.payload);
      const parts = message.payload ? selectMimeParts(mimePart(message.payload)) : undefined;
      const body = parts ? await readMimeBody(parts.body,
        async part => decodeText(await partContent(accessToken, id, part), part),
        async (part, maxBytes) => {
          if (part.body?.attachmentId && part.body.size === undefined) return;
          const data = await partData(accessToken, id, part).catch((error: unknown) => {
            if (error instanceof MailError && error.code === 'missing') return '';
            throw error;
          });
          if (data.length <= Math.ceil(maxBytes / 3) * 4) return Buffer.from(data, 'base64url');
        }, formatHtml,
      ) : { text: '' };
      const to = parsed.to ? [parsed.to].flat() : [];
      const cc = parsed.cc ? [parsed.cc].flat() : [];
      return {
        ...body,
        attachments: parts?.attachments.map(({ file }) => file) ?? [],
        recipients: addresses([...to, ...cc].flatMap(({ value }) => value)),
        replyTo: addresses(parsed.replyTo?.value ?? []),
        messageId: parsed.messageId,
        references: typeof parsed.references === 'string' ? [parsed.references] : parsed.references,
        threadId: message.threadId,
      };
    },

    async readAttachment(messageId, attachmentId) {
      const accessToken = await getAccessToken();
      const message = await gmailRequest<GmailMessage>(accessToken, `messages/${encodeURIComponent(messageId)}?format=full`);
      if (message.payload) {
        const attachment = selectMimeParts(mimePart(message.payload)).attachments.find(({ file }) => file.id === attachmentId);
        if (attachment) {
          return { name: attachment.file.name, content: await partContent(accessToken, messageId, attachment.source) };
        }
      }
      throw new MailError('missing', 'Gmail 中找不到这个附件。');
    },

    async send(message) {
      const accessToken = await getAccessToken();
      let raw: Buffer;
      try {
        const MailComposer = require('nodemailer/lib/mail-composer') as typeof import('nodemailer/lib/mail-composer').default;
        const reply = message.reply;
        const references = [...new Set([...(reply?.references ?? []), ...(reply?.messageId ? [reply.messageId] : [])])];
        const mime = new MailComposer({
          from: { ...message.from, name: message.from.name ?? '' },
          to: message.to,
          cc: message.cc,
          bcc: message.bcc,
          subject: message.subject,
          text: message.text,
          inReplyTo: reply?.messageId,
          references,
          attachments: message.attachments.map(({ name, path }) => ({ filename: name, path })),
          disableUrlAccess: true,
        }).compile();
        mime.keepBcc = true;
        raw = await mime.build();
      } catch {
        throw new MailError('send', '无法生成 Gmail 邮件，请检查所选附件是否可读。');
      }
      await gmailRequest(accessToken, 'messages/send', {
        raw: raw.toString('base64url'),
        threadId: message.reply?.messageId ? message.reply.threadId : undefined,
      });
    },
  };
}
