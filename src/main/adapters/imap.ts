import { buffer } from 'node:stream/consumers';
import { ImapFlow } from 'imapflow';
import type {
  FetchMessageObject, ImapAttribute, ImapFlowError, ImapResponse, MailboxObject, MessageAddressObject,
  MessageStructureObject, SearchObject,
} from 'imapflow';
import { encodePath, hasCapability } from 'imapflow/lib/tools';
import type { NodemailerError, SMTPTransportOptions } from 'nodemailer';
import { attachmentLimit, inboxFolder, inboxFolderId, searchLimit } from '../../shared/mail';
import type {
  MailAddress, MailConnection, MailFolder, MailSearchFilters, MessageHeader, ProviderId,
} from '../../shared/mail';
import { inboxSeedLimit, MailError } from '../adapter';
import type { AdapterSearchResult, ImapCredential, InboxCursor, InboxReadOutcome, MailAdapter } from '../adapter';
import { readMimeBody, selectMimeParts, type MimePart } from '../mime-parts';

const imapDay = 86_400_000;
const connectionTimeout = 15_000;
const socketTimeout = 45_000;
const messageIdPattern = /^<[^<>\s@]+@[^<>\s]+>$/u;
const missingMessage = '这封邮件已不在当前文件夹中，请同步后重试。';
const summaryFields = { envelope: true, flags: true, bodyStructure: true, size: true };
const folderKinds = new Map<string, MailFolder['kind']>([
  ['\\inbox', 'inbox'], ['\\sent', 'sent'], ['\\archive', 'archive'], ['\\all', 'all'],
  ['\\drafts', 'drafts'], ['\\junk', 'junk'], ['\\trash', 'trash'],
]);

const presetHosts = {
  qq: ['imap.qq.com', 'smtp.qq.com'],
  netease: ['imap.163.com', 'smtp.163.com'],
  xjtu: ['stu.xjtu.edu.cn', 'stu.xjtu.edu.cn'],
  outlook: ['outlook.office365.com', 'smtp-mail.outlook.com'],
  gmail: undefined,
  custom: undefined,
} satisfies Record<ProviderId, [string, string] | undefined>;

export function getImapPreset(provider: ProviderId, email: string): MailConnection | undefined {
  const hosts = presetHosts[provider];
  if (!hosts) return undefined;
  return {
    username: email,
    imap: { host: hosts[0], port: 993, security: 'tls' },
    smtp: provider === 'outlook'
      ? { host: hosts[1], port: 587, security: 'starttls' }
      : { host: hosts[1], port: 465, security: 'tls' },
  };
}

function imapFailure(error: unknown): MailError {
  if (error instanceof MailError) return error;
  if (error instanceof Error && (error as ImapFlowError).authenticationFailed) {
    return new MailError('auth', 'IMAP 身份验证失败，请检查授权信息及邮箱的 IMAP 服务设置。');
  }
  return new MailError('network', 'IMAP 操作未完成，请检查网络连接和收件服务器设置。');
}

function smtpFailure(error: unknown, sending: boolean): MailError {
  if (error instanceof MailError) return error;
  const { code, command, responseCode, timeoutType, originalCode } = (error ?? {}) as Partial<NodemailerError>;
  if (code === 'EAUTH' || code === 'ENOAUTH' || code === 'EOAUTH2') {
    return new MailError('auth', 'SMTP 身份验证失败，请检查授权信息及邮箱的 SMTP 服务设置。');
  }
  if (code === 'ETLS' || code === 'EREQUIRETLS') {
    return new MailError('network', 'SMTP 安全连接失败，请检查发件服务器的地址、端口和加密方式。');
  }
  if (!sending || code === 'EDNS' || originalCode === 'ECONNREFUSED'
    || (timeoutType && timeoutType !== 'SOCKET_TIMEOUT')) {
    return new MailError('network', '无法连接 SMTP 服务器，请检查网络连接和发件服务器设置。');
  }
  if (code === 'EENVELOPE' || code === 'EMAXRECIPIENTS' || code === 'EMESSAGE'
    || code === 'ESTREAM' || command === 'API'
    || (responseCode && responseCode >= 400 && (command === 'MAIL FROM' || command === 'RCPT TO' || command === 'DATA'))) {
    return new MailError('send', 'SMTP 服务器未接受这封邮件，请检查发件账号、收件人和附件。');
  }
  return new MailError('send', '未收到 SMTP 服务器的发送确认。邮件可能已经发出，请先核对发送结果再决定是否重发。');
}

function addresses(values: MessageAddressObject[] = []): MailAddress[] {
  return values.flatMap(({ address, name }) => address ? [{ address, name }] : []);
}

function isSeen(flags: Set<string>): boolean {
  return Array.from(flags).some(flag => flag.toLowerCase() === '\\seen');
}

function isDeleted(flags: Set<string>): boolean {
  return Array.from(flags).some(flag => flag.toLowerCase() === '\\deleted');
}

function mimePart(node: MessageStructureObject): MimePart<string> {
  const id = node.part ?? 'text';
  const filename = node.dispositionParameters?.filename || node.parameters?.name;
  const size = node.encoding === 'base64' || node.encoding === 'quoted-printable' ? undefined : node.size;
  return {
    source: id,
    file: {
      id,
      name: filename || (node.type === 'message/rfc822' ? '邮件.eml' : '附件 ' + id),
      contentType: node.type,
      size: size ?? null,
    },
    explicitAttachment: Boolean(filename) || node.disposition === 'attachment',
    contentId: node.id,
    relatedStart: node.parameters?.start,
    children: node.type.startsWith('multipart/') ? (node.childNodes ?? []).map(mimePart) : [],
  };
}

function checkedUid(id: string, mailbox: MailboxObject): number {
  const match = /^([1-9]\d*):([1-9]\d*)$/u.exec(id);
  const uid = Number(match?.[2]);
  if (!match || match[1] !== mailbox.uidValidity.toString() || uid > 0xffff_ffff) {
    throw new MailError('missing', missingMessage);
  }
  return uid;
}

async function downloadPart(client: ImapFlow, uid: number, part: string, decodeText: boolean): Promise<Buffer> {
  const { content } = await client.download(uid, part, {
    uid: true,
    decodeText,
    maxBytes: attachmentLimit + 1,
  });
  if (!content) throw new MailError('missing', '这封邮件的内容已不可用，请同步后重试。');
  const bytes = await buffer(content);
  if (bytes.length > attachmentLimit) {
    throw new MailError('invalid', decodeText ? '邮件正文超过 20 MiB，无法打开。' : '附件超过 20 MiB，无法保存。');
  }
  return bytes;
}

async function openFolder(client: ImapFlow, folderId: string, readOnly = true): Promise<MailboxObject> {
  const mailbox = await client.mailboxOpen(folderId, { readOnly }).catch((error: ImapFlowError) => {
    if (error.mailboxMissing) throw new MailError('missing', '该邮箱文件夹已不可用，请刷新文件夹列表。');
    if (error.serverResponseCode === 'NOPERM') throw new MailError('invalid', '邮箱服务器未授权访问此文件夹。');
    throw error;
  });
  if (!mailbox?.uidValidity || !Number.isInteger(mailbox.exists)) {
    throw new MailError('network', 'IMAP 服务器未返回有效的文件夹状态。');
  }
  if (!readOnly && mailbox.readOnly) throw new MailError('invalid', '此文件夹为只读，无法更改邮件。');
  return mailbox;
}

function supportsMove(client: ImapFlow): boolean {
  return hasCapability(client, 'MOVE') || hasCapability(client, 'UIDPLUS');
}

async function visibleFolders(client: ImapFlow): Promise<MailFolder[]> {
  const canMove = supportsMove(client);
  return (await client.list({ listOnly: true })).flatMap(entry => {
    const flags = new Set(Array.from(entry.flags, flag => flag.toLowerCase()));
    if (flags.has('\\noselect') || flags.has('\\nonexistent')) return [];
    const use = entry.specialUse?.toLowerCase();
    const advertisedKind = [...flags].map(flag => folderKinds.get(flag)).find(kind => kind !== undefined);
    const kind = entry.path === inboxFolderId ? 'inbox'
      : advertisedKind ?? folderKinds.get(use ?? '') ?? 'custom';
    const writable = canMove && kind !== 'all' && !flags.has('\\flagged');
    return [{
      id: entry.path,
      name: kind === 'inbox' ? inboxFolder.name : entry.path,
      kind,
      canMoveFrom: writable,
      canMoveTo: writable,
    }];
  });
}

async function folderPermissions(client: ImapFlow, folder: MailFolder): Promise<MailFolder> {
  if (!folder.canMoveTo || !client.capabilities.has('ACL')) return folder;
  // ImapFlow does not expose MYRIGHTS as a high-level method.
  const commands = client as ImapFlow & {
    exec(command: 'MYRIGHTS', args: ImapAttribute[], options: {
      untagged: { MYRIGHTS: (response: ImapResponse) => void };
    }): Promise<{ next(): void }>;
  };
  let rights = '';
  try {
    const response = await commands.exec('MYRIGHTS', [{ type: 'STRING', value: encodePath(client, folder.id) }], {
      untagged: {
        MYRIGHTS(message) {
          rights = message.attributes?.[1]?.value?.toString() ?? '';
        },
      },
    });
    response.next();
  } catch (error) {
    const { responseStatus } = error as ImapFlowError;
    if (responseStatus !== 'NO' && responseStatus !== 'BAD') throw error;
  }
  return {
    ...folder,
    canMoveFrom: rights.includes('r') && rights.includes('t') && rights.includes('e'),
    canMoveTo: rights.includes('i'),
  };
}

function summarizeMessage(
  message: FetchMessageObject, folder: MailFolder, uidValidity: bigint, receivedAt: number,
): MessageHeader {
  if (!message.envelope || !message.flags || !message.bodyStructure) {
    throw new MailError('network', 'IMAP 服务器未返回完整的邮件摘要。');
  }
  const size = message.size;
  return {
    id: String(uidValidity) + ':' + message.uid,
    sender: addresses(message.envelope.from)[0] ?? { name: '未知发件人', address: '' },
    subject: message.envelope.subject ?? '',
    receivedAt: new Date(receivedAt).toISOString(),
    unread: !isSeen(message.flags),
    hasAttachments: selectMimeParts(mimePart(message.bodyStructure)).attachments.length > 0,
    folder: folder.name,
    folderId: folder.id,
    ...(typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}),
  };
}

function receivedTime(internalDate: FetchMessageObject['internalDate']): number {
  const receivedAt = internalDate ? new Date(internalDate).getTime() : NaN;
  if (!Number.isFinite(receivedAt)) throw new MailError('network', 'IMAP 服务器未返回有效的邮件接收时间。');
  return receivedAt;
}

async function folderHeaders(
  client: ImapFlow, folder: MailFolder, filters: MailSearchFilters, limit: number,
): Promise<{ messages: MessageHeader[]; limited: boolean }> {
  const mailbox = await openFolder(client, folder.id);
  if (mailbox.exists === 0) return { messages: [], limited: false };
  const since = filters.since ? Date.parse(filters.since) : -Infinity;
  const before = filters.before ? Date.parse(filters.before) : Infinity;
  const query: SearchObject = { deleted: false };
  if (filters.sender) query.from = filters.sender;
  if (filters.subject) query.subject = filters.subject;
  if (filters.keyword) query.or = [{ from: filters.keyword }, { subject: filters.keyword }];
  if (filters.read !== 'all') query.seen = filters.read === 'read';
  // The server compares the date in INTERNALDATE's own offset. Widen the days, then check the exact instants.
  if (filters.since) query.since = new Date(since - imapDay);
  if (filters.before) query.before = new Date(before + 2 * imapDay);
  const uids = await client.search(query, { uid: true, strict: true });
  if (!uids) throw new MailError('network', 'IMAP 服务器拒绝了文件夹搜索。');
  const candidates: { uid: number; receivedAt: number }[] = [];
  for (let offset = 0; offset < uids.length; offset += 500) {
    const dates = client.fetch(uids.slice(offset, offset + 500), { internalDate: true }, { uid: true });
    for await (const { uid, internalDate } of dates) {
      const receivedAt = receivedTime(internalDate);
      if (receivedAt >= since && receivedAt < before) candidates.push({ uid, receivedAt });
    }
  }
  candidates.sort((a, b) => b.receivedAt - a.receivedAt || b.uid - a.uid);
  const selected = candidates.slice(0, limit);
  if (!selected.length) return { messages: [], limited: candidates.length > limit };
  const messages = await client.fetchAll(selected.map(({ uid }) => uid), summaryFields, { uid: true });
  const byUid = new Map(messages.map(message => [message.uid, message]));
  return {
    limited: candidates.length > limit,
    messages: selected.flatMap(({ uid, receivedAt }) => {
      const message = byUid.get(uid);
      return message ? [summarizeMessage(message, folder, mailbox.uidValidity, receivedAt)] : [];
    }),
  };
}

export function createImapAdapter(
  connection: MailConnection,
  getCredential: () => Promise<ImapCredential>,
): MailAdapter {
  async function withImap<T>(run: (client: ImapFlow) => Promise<T>): Promise<T> {
    const credential = await getCredential().catch((error: unknown) => { throw imapFailure(error); });
    const { username, imap } = connection;
    const client = new ImapFlow({
      host: imap.host,
      port: imap.port,
      secure: imap.security === 'tls',
      doSTARTTLS: imap.security === 'starttls',
      tls: { rejectUnauthorized: true },
      auth: credential.kind === 'oauth'
        ? { user: username, accessToken: credential.accessToken }
        : { user: username, pass: credential.password },
      logger: false,
      clientInfo: { name: 'MailManager' },
      disableAutoIdle: true,
      connectionTimeout,
      socketTimeout,
    });
    client.on('error', () => client.close());
    try {
      await client.connect();
      return await run(client);
    } catch (error) {
      throw imapFailure(error);
    } finally {
      client.close();
    }
  }

  async function moveMessage(folderId: string, id: string, targetFolderId?: string): Promise<void> {
    await withImap(async client => {
      if (!supportsMove(client)) {
        throw new MailError('invalid', '此邮箱服务器不支持按单封邮件安全移动。');
      }
      const folders = await visibleFolders(client);
      const source = folders.find(folder => folder.id === folderId);
      if (!source) throw new MailError('missing', '源文件夹已不可用，请刷新文件夹列表。');
      if (!(await folderPermissions(client, source)).canMoveFrom) {
        throw new MailError('invalid', '无法从此文件夹移动邮件。');
      }
      const destination = targetFolderId === undefined
        ? folders.find(folder => folder.kind === 'archive')
        : folders.find(folder => folder.id === targetFolderId);
      if (targetFolderId !== undefined && !destination) {
        throw new MailError('missing', '目标文件夹已不可用，请刷新文件夹列表。');
      }
      if (destination?.id === folderId) throw new MailError('invalid', '邮件已在此文件夹中。');
      if (destination && !(await folderPermissions(client, destination)).canMoveTo) {
        throw new MailError('invalid', '无法把邮件移入此文件夹。');
      }
      const mailbox = await openFolder(client, source.id, false);
      const uid = checkedUid(id, mailbox);
      if (!await client.fetchOne(uid, { uid: true }, { uid: true })) throw new MailError('missing', missingMessage);
      if (!hasCapability(client, 'MOVE') && mailbox.permanentFlags
        && !mailbox.permanentFlags.has('\\Deleted') && !mailbox.permanentFlags.has('\\*')) {
        throw new MailError('invalid', '此文件夹不允许移除源邮件。');
      }
      const path = destination?.id ?? (await client.mailboxCreate('Archive')).path;
      if (path === folderId) throw new MailError('invalid', '邮件已在此文件夹中。');
      // With MOVE or UIDPLUS, the library removes only the requested UID.
      if (!await client.messageMove(uid, path, { uid: true })) {
        throw new MailError('invalid', '服务器未确认移动成功，请刷新源文件夹和目标文件夹后核对。');
      }
    });
  }

  async function listFolder(folder: MailFolder, since: Date, limit: number): Promise<MessageHeader[]> {
    if (limit === 0) return [];
    const filters: MailSearchFilters = { since: since.toISOString(), read: 'all' };
    return withImap(async client => (await folderHeaders(client, folder, filters, limit)).messages);
  }

  async function smtpTransport() {
    const { createTransport } = require('nodemailer') as typeof import('nodemailer');
    const credential = await getCredential();
    const { smtp, smtpUsername, username } = connection;
    const user = smtpUsername ?? username;
    const options: SMTPTransportOptions = {
      host: smtp.host,
      port: smtp.port,
      secure: smtp.security === 'tls',
      requireTLS: smtp.security === 'starttls',
      tls: { rejectUnauthorized: true },
      auth: credential.kind === 'oauth'
        ? { type: 'OAuth2', user, accessToken: credential.accessToken }
        : { user, pass: credential.smtpPassword ?? credential.password },
      forceAuth: true,
      logger: false,
      debug: false,
      disableUrlAccess: true,
      connectionTimeout,
      socketTimeout,
    };
    return createTransport(options);
  }

  return {
    async test() {
      await withImap(client => openFolder(client, inboxFolderId));
      try {
        await (await smtpTransport()).verify();
      } catch (error) {
        throw smtpFailure(error, false);
      }
    },

    listInbox(since, limit) {
      return listFolder(inboxFolder, since, limit);
    },

    listFolders() {
      return withImap(async client => {
        const folders: MailFolder[] = [];
        for (const folder of await visibleFolders(client)) {
          folders.push(await folderPermissions(client, folder));
        }
        return folders;
      });
    },

    listFolder,

    async scanFolder(folder, onBatch) {
      await withImap(async client => {
        const mailbox = await openFolder(client, folder.id);
        if (mailbox.exists === 0) return;
        const uids = await client.search({ deleted: false }, { uid: true, strict: true });
        if (!uids) throw new MailError('network', 'IMAP 服务器拒绝了文件夹索引。');
        const fields = { ...summaryFields, internalDate: true };
        for (let offset = 0; offset < uids.length; offset += 100) {
          const requestedUids = uids.slice(offset, offset + 100);
          const messages = await client.fetchAll(requestedUids, fields, { uid: true });
          const byUid = new Map(messages.map(message => [message.uid, message]));
          const headers = requestedUids.flatMap(uid => {
            const message = byUid.get(uid);
            if (!message || isDeleted(message.flags ?? new Set())) return [];
            return [summarizeMessage(message, folder, mailbox.uidValidity, receivedTime(message.internalDate))];
          });
          if (headers.length) onBatch(headers);
        }
      });
    },

    syncInbox(state, onBatch) {
      return withImap(async client => {
        const mailbox = await openFolder(client, inboxFolderId);
        const { uidValidity, uidNext: reportedUidNext, exists, highestModseq } = mailbox;
        const uidNext = typeof reportedUidNext === 'number' && Number.isInteger(reportedUidNext)
          && reportedUidNext > 0 && reportedUidNext <= 0xffff_ffff
          ? reportedUidNext : undefined;
        const cursor: InboxCursor = {
          kind: 'imap', uidValidity: String(uidValidity), uidNext, exists, modSeq: highestModseq?.toString(),
        };
        const old = state.cursor?.kind === 'imap' && state.cursor.uidValidity === cursor.uidValidity ? state.cursor : undefined;
        const oldUidNext = old?.uidNext;
        const oldUpperUid = oldUidNext === undefined ? old?.lastUid ?? 0 : oldUidNext - 1;
        const incremental = old && oldUidNext !== undefined && uidNext !== undefined;
        const key = (uid: number) => cursor.uidValidity + ':' + uid;
        const presentUids = async () => {
          const uids = exists ? await client.search({ deleted: false }, { uid: true, strict: true }) : [];
          if (!uids) throw new MailError('network', 'IMAP 服务器拒绝了收件箱变更查询。');
          return uids;
        };
        const headersFor = async (uids: number[]) => {
          for (let offset = 0; offset < uids.length; offset += 100) {
            const messages = await client.fetchAll(uids.slice(offset, offset + 100), { ...summaryFields, internalDate: true }, { uid: true });
            onBatch({ headers: messages.flatMap((message) => isDeleted(message.flags ?? new Set()) ? [] : [
              summarizeMessage(message, inboxFolder, uidValidity, receivedTime(message.internalDate)),
            ]) });
          }
        };
        let fullySynced = state.fullySynced;
        if (!incremental) {
          const present = await presentUids();
          const lastUid = Math.max(oldUpperUid, present.at(-1) ?? 0);
          if (uidNext === undefined || uidNext <= lastUid) {
            cursor.uidNext = undefined;
            // Keep the last known UID bound across deletions so partial indexes still pick up every new message.
            cursor.lastUid = lastUid || undefined;
          }
          fullySynced ||= present.length <= inboxSeedLimit;
          if (!old) {
            await headersFor(fullySynced ? present : present.slice(-inboxSeedLimit));
            return { cursor, replace: true, fullySynced };
          }
          const indexed = state.indexedIds();
          const missing: number[] = [];
          for (const [index, uid] of present.entries()) {
            if (!indexed.delete(key(uid)) && (fullySynced || uid > oldUpperUid || index >= present.length - inboxSeedLimit)) {
              missing.push(uid);
            }
          }
          await headersFor(missing);
          if (indexed.size) onBatch({ retain: present.map(key) });
        } else {
          if (uidNext < oldUidNext) {
            throw new MailError('network', 'IMAP 服务器返回了倒退的收件箱 UIDNEXT。');
          }

          let added = 0;
          if (uidNext > oldUidNext && exists) {
            let headers: MessageHeader[] = [];
            const messages = client.fetch(`${oldUidNext}:${uidNext - 1}`, { ...summaryFields, internalDate: true }, { uid: true });
            for await (const message of messages) {
              added++;
              if (!isDeleted(message.flags ?? new Set())) {
                headers.push(summarizeMessage(message, inboxFolder, uidValidity, receivedTime(message.internalDate)));
              }
              if (headers.length === 100) {
                onBatch({ headers });
                headers = [];
              }
            }
            if (headers.length) onBatch({ headers });
          }

          if (exists !== old.exists + added) onBatch({ retain: (await presentUids()).map(key) });
        }

        if (cursor.modSeq && old.modSeq) {
          if (exists && oldUpperUid > 0 && cursor.modSeq !== old.modSeq) {
            let flags: { id: string; unread: boolean }[] = [];
            let removed: string[] = [];
            const restored: number[] = [];
            const changed = client.fetch(`1:${oldUpperUid}`, { flags: true }, { uid: true, changedSince: BigInt(old.modSeq) });
            for await (const message of changed) {
              if (!message.flags) throw new MailError('network', 'IMAP 服务器未返回邮件标记。');
              const id = key(message.uid);
              if (isDeleted(message.flags)) removed.push(id);
              else if (state.contains(id)) flags.push({ id, unread: !isSeen(message.flags) });
              else if (incremental && fullySynced) restored.push(message.uid);
              if (flags.length + removed.length === 100) {
                onBatch({ flags, removed });
                flags = [];
                removed = [];
              }
            }
            onBatch({ flags, removed });
            await headersFor(restored);
          }
        } else if (exists) {
          const recent = state.recentIds().map(id => checkedUid(id, mailbox));
          if (recent.length) {
            const flags: { id: string; unread: boolean }[] = [];
            const missing = new Set(recent);
            for await (const message of client.fetch(recent, { flags: true }, { uid: true })) {
              if (!message.flags) throw new MailError('network', 'IMAP 服务器未返回邮件标记。');
              if (isDeleted(message.flags)) continue;
              missing.delete(message.uid);
              flags.push({ id: key(message.uid), unread: !isSeen(message.flags) });
            }
            onBatch({ flags, removed: [...missing].map(key) });
          }
        }
        return { cursor, replace: false, fullySynced };
      });
    },

    async getStorageQuota() {
      return withImap(async client => {
        const quota = await client.getQuota(inboxFolderId);
        if (!quota || !quota.storage) return null;
        const { usage: usedBytes, limit: limitBytes } = quota.storage;
        if (typeof usedBytes !== 'number' || !Number.isSafeInteger(usedBytes) || usedBytes < 0) return null;
        return typeof limitBytes === 'number' && Number.isSafeInteger(limitBytes) && limitBytes >= 0
          ? { usedBytes, limitBytes } : { usedBytes };
      }).catch((error: unknown) => {
        if (error instanceof MailError) return null;
        throw error;
      });
    },

    async search(filters, folder, limit) {
      const coverage: AdapterSearchResult = { checkedFolders: [], notCheckedFolders: [], limited: false, messages: [] };
      const resultLimit = Math.min(limit, searchLimit);
      try {
        return await withImap(async client => {
          const folders = folder ? [folder] : (await visibleFolders(client)).filter(
            item => item.kind !== 'junk' && item.kind !== 'trash' && item.kind !== 'all',
          );
          for (const current of folders) {
            try {
              const result = await folderHeaders(client, current, filters, resultLimit);
              const combined = coverage.messages.concat(result.messages)
                .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
              coverage.messages = combined.slice(0, resultLimit);
              coverage.limited ||= result.limited || combined.length > resultLimit;
              coverage.checkedFolders.push(current.name);
            } catch (error) {
              coverage.notCheckedFolders.push(current.name);
              coverage.error ??= imapFailure(error).message;
            }
          }
          return coverage;
        });
      } catch (error) {
        coverage.notCheckedFolders.push(folder?.name ?? '全部常用文件夹');
        coverage.error = imapFailure(error).message;
        return coverage;
      }
    },

    async readMessage(id, folderId = inboxFolderId, formatHtml) {
      return withImap(async client => {
        const mailbox = await openFolder(client, folderId);
        const uid = checkedUid(id, mailbox);
        const message = await client.fetchOne(uid, {
          envelope: true,
          bodyStructure: true,
          headers: ['References'],
        }, { uid: true });
        if (!message) throw new MailError('missing', missingMessage);
        if (!message.envelope || !message.bodyStructure) {
          throw new MailError('network', 'IMAP 服务器未返回完整的邮件结构。');
        }
        const { body, attachments } = selectMimeParts(mimePart(message.bodyStructure));
        const content = await readMimeBody(body,
          async part => (await downloadPart(client, uid, part, true)).toString('utf8'),
          async (part, maxBytes) => {
            const { content } = await client.download(uid, part, { uid: true, decodeText: false, maxBytes: maxBytes + 1 });
            return content ? buffer(content) : undefined;
          }, formatHtml,
        );
        const envelope = message.envelope;
        const { simpleParser } = require('mailparser') as typeof import('mailparser');
        const headers = message.headers ? await simpleParser(message.headers) : undefined;
        const rawReferences = headers?.references || envelope.inReplyTo;
        const references = (Array.isArray(rawReferences) ? rawReferences : rawReferences?.split(/\s+/u) ?? [])
          .filter(value => messageIdPattern.test(value));
        const replyTo = addresses(envelope.replyTo);
        return {
          ...content,
          attachments: attachments.map(({ file }) => file),
          recipients: addresses(envelope.to),
          replyTo: replyTo.length ? replyTo : addresses(envelope.from),
          messageId: envelope.messageId && messageIdPattern.test(envelope.messageId) ? envelope.messageId : undefined,
          references,
          threadId: message.threadId,
        };
      });
    },

    async readAttachment(messageId, attachmentId, folderId = inboxFolderId) {
      return withImap(async client => {
        const mailbox = await openFolder(client, folderId);
        const uid = checkedUid(messageId, mailbox);
        const message = await client.fetchOne(uid, { bodyStructure: true }, { uid: true });
        if (!message) throw new MailError('missing', missingMessage);
        if (!message.bodyStructure) throw new MailError('network', 'IMAP 服务器未返回完整的邮件结构。');
        const attachment = selectMimeParts(mimePart(message.bodyStructure)).attachments.find(({ file }) => file.id === attachmentId);
        if (!attachment) throw new MailError('missing', '找不到此附件。');
        return { name: attachment.file.name, content: await downloadPart(client, uid, attachment.source, false) };
      });
    },

    async setRead(folderId, id, read) {
      await withImap(async client => {
        const mailbox = await openFolder(client, folderId, false);
        const uid = checkedUid(id, mailbox);
        if (!await client.fetchOne(uid, { uid: true }, { uid: true })) throw new MailError('missing', missingMessage);
        const flag = '\\Seen';
        const options = { uid: true, silent: true };
        const applied = read
          ? await client.messageFlagsAdd(uid, [flag], options)
          : await client.messageFlagsRemove(uid, [flag], options);
        if (!applied) throw new MailError('invalid', '邮箱服务器未确认已读状态变更。');
        const updated = await client.fetchOne(uid, { flags: true }, { uid: true });
        if (!updated) throw new MailError('missing', missingMessage);
        if (!updated.flags || isSeen(updated.flags) !== read) {
          throw new MailError('invalid', '邮箱服务器未保存已读状态变更。');
        }
      });
    },

    async markInboxRead(ids, onBatch) {
      await withImap(async client => {
        const mailbox = await openFolder(client, inboxFolderId, false);
        const options = { uid: true };
        for (let offset = 0; offset < ids.length; offset += 200) {
          const outcomes: InboxReadOutcome[] = [];
          const idsByUid = new Map<number, string>();
          for (const id of ids.slice(offset, offset + 200)) {
            try {
              idsByUid.set(checkedUid(id, mailbox), id);
            } catch (error) {
              if (!(error instanceof MailError)) throw error;
              outcomes.push({ id, error: error.message });
            }
          }

          if (idsByUid.size) {
            const uids = [...idsByUid.keys()];
            const applied = await client.messageFlagsAdd(uids, ['\\Seen'], { ...options, silent: true });
            if (applied) {
              const messages = await client.fetchAll(uids, { flags: true }, options);
              const byUid = new Map(messages.map(message => [message.uid, message]));
              for (const [uid, id] of idsByUid) {
                const message = byUid.get(uid);
                if (!message) outcomes.push({ id, error: missingMessage });
                else if (message.flags && isSeen(message.flags)) outcomes.push({ id });
                else outcomes.push({ id, error: '邮箱服务器未保存已读状态变更。' });
              }
            } else {
              for (const id of idsByUid.values()) outcomes.push({ id, error: '邮箱服务器未确认已读状态变更。' });
            }
          }
          onBatch(outcomes);
        }
      });
    },

    archive(folderId, id) {
      return moveMessage(folderId, id);
    },

    move(folderId, id, targetFolderId) {
      return moveMessage(folderId, id, targetFolderId);
    },

    async send(message) {
      try {
        const smtp = await smtpTransport();
        const replyId = message.reply?.messageId;
        const references = [...new Set(message.reply?.references ?? [])].filter(id => id !== replyId);
        if (replyId) references.push(replyId);
        const result = await smtp.sendMail({
          from: message.from,
          to: message.to,
          cc: message.cc,
          bcc: message.bcc,
          subject: message.subject,
          text: message.text,
          attachments: message.attachments.map(({ name, path }) => ({ filename: name, path })),
          inReplyTo: replyId,
          references: references.length ? references : undefined,
        });
        if (result.rejected.length) {
          throw new MailError('send', '部分收件人已被 SMTP 服务器拒绝，其余收件人已提交。请核对发送结果后再决定是否重发。');
        }
      } catch (error) {
        throw smtpFailure(error, true);
      }
    },
  };
}
