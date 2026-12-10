import { randomUUID } from 'node:crypto';
import { stat, writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { attachmentLimit, inboxFolderId, searchLimit } from '../shared/mail';
import type {
  AddAccountInput, InboxMessageRef, MailAccount, MailDetail, MailFolder, MailPage, MailSearchFilters,
  MailSearchInput, MailSearchResult,
  MailStorageStats, MailSummary, MarkInboxReadResult, OAuthClientInput, OAuthProviderId, PickedAttachment,
  SearchCoverage, SendMailInput,
} from '../shared/mail';
import { MailError } from './adapter';
import type { ImapCredential, MailAdapter, OAuthClientConfiguration, OutgoingMail } from './adapter';
import { mailHtmlToText } from './mime-parts';
import type { NativePlatform } from './platform';
import { publicAccount, oauthStorageKey } from './workspace';
import type { Workspace, StoredAccount } from './workspace';
import { emailAddress, passwordField } from './validation';

type AccountCredential =
  | Extract<ImapCredential, { kind: 'password' }>
  | { kind: 'oauth'; clientId: string; state: string };

interface AttachmentFile extends PickedAttachment {
  path: string;
}

function isOAuth(provider: StoredAccount['provider']): provider is OAuthProviderId {
  return provider === 'outlook' || provider === 'gmail';
}

const imap = () => require('./adapters/imap') as typeof import('./adapters/imap');
const oauth = () => require('./adapters/oauth') as typeof import('./adapters/oauth');

function messageKey(accountId: string, folderId: string, messageId: string): string {
  return JSON.stringify([accountId, folderId, messageId]);
}

export class MailClient {
  private readonly operations = new Map<string, Promise<unknown>>();
  private readonly selectedFiles = new Map<string, AttachmentFile>();
  private readonly onlineMessages = new Map<string, MailSummary>();
  private searchRevision = 0;

  constructor(
    private readonly workspace: Workspace,
    private readonly native: NativePlatform,
  ) {}

  addAccount(input: AddAccountInput): Promise<MailAccount> {
    return this.queue('setup:' + input.provider, async () => {
      const provider = input.provider;
      let connection = null;
      let identity: string | null = null;
      let accessToken: string | undefined;
      let email: string;
      let credential: AccountCredential;
      if (isOAuth(provider)) {
        const configuration = await this.oauthClient(provider);
        const authorized = await oauth().authorize(provider, configuration, (url) => this.native.openExternal(url), input.email);
        email = emailAddress(authorized.email);
        identity = authorized.identity;
        accessToken = authorized.accessToken;
        credential = { kind: 'oauth', clientId: configuration.clientId, state: authorized.state };
        if (provider === 'outlook') connection = imap().getImapPreset(provider, email)!;
      } else {
        email = input.email!;
        credential = { kind: 'password', password: input.password!, smtpPassword: input.smtpPassword };
        connection = provider === 'custom' ? input.connection! : imap().getImapPreset(provider, email)!;
      }

      if (this.workspace.findAccount(provider, email, identity)) {
        throw new MailError('invalid', '这个邮箱已添加。请在账号管理中重新授权。');
      }
      const account: StoredAccount = {
        id: randomUUID(), provider, email, identity, connection,
        name: input.name || email, status: 'ready', lastSyncAt: null, syncError: null,
      };
      const adapter = await this.adapter(account, credential, accessToken);
      await adapter.test();
      await this.workspace.insertAccount(account, JSON.stringify(credential));
      return publicAccount(account);
    });
  }

  renameAccount(id: string, name: string): Promise<MailAccount> {
    return this.withAccount(id, async (account) => {
      const displayName = name || account.email;
      this.workspace.renameAccount(id, displayName);
      return publicAccount({ ...account, name: displayName });
    });
  }

  setAccountGroup(id: string, groupName: string): Promise<MailAccount> {
    return this.withAccount(id, async (account) => {
      this.workspace.setAccountGroup(id, groupName);
      return publicAccount({ ...account, groupName: groupName || undefined });
    });
  }

  reauthorizeAccount(id: string, password?: string, smtpPassword?: string): Promise<MailAccount> {
    return this.queue(id, async () => {
      const account = this.account(id);
      let accessToken: string | undefined;
      let credential: AccountCredential;
      if (isOAuth(account.provider)) {
        const configuration = await this.oauthClient(account.provider);
        const authorized = await oauth().authorize(account.provider, configuration, (url) => this.native.openExternal(url), account.email);
        if (authorized.identity !== account.identity) {
          throw new MailError('invalid', '浏览器中选中的账号与原邮箱不同，请重新选择原账号。');
        }
        credential = { kind: 'oauth', clientId: configuration.clientId, state: authorized.state };
        accessToken = authorized.accessToken;
      } else {
        credential = {
          kind: 'password',
          password: passwordField(password),
          smtpPassword: account.provider === 'custom' && smtpPassword ? passwordField(smtpPassword, 'SMTP 密码') : undefined,
        };
      }
      const adapter = await this.adapter(account, credential, accessToken);
      await adapter.test();
      await this.workspace.updateAuthorization(id, JSON.stringify(credential));
      return publicAccount({ ...account, status: 'ready', syncError: null });
    });
  }

  removeAccount(id: string): Promise<null> {
    return this.withAccount(id, async () => {
      this.workspace.removeAccount(id);
      for (const [key, message] of this.onlineMessages) {
        if (message.accountId === id) this.onlineMessages.delete(key);
      }
      return null;
    });
  }

  setOAuthClient(input: OAuthClientInput): Promise<null> {
    return this.queue('setup:' + input.provider, async () => {
      await this.workspace.setCredential(oauthStorageKey(input.provider), JSON.stringify({
        clientId: input.clientId, clientSecret: input.clientSecret,
      }));
      return null;
    });
  }

  getFolders(id: string): MailFolder[] {
    this.account(id);
    return this.workspace.getFolders(id);
  }

  getMessages(id: string | null, folderId = inboxFolderId, offset = 0, filters?: MailSearchFilters): MailPage {
    if (id !== null) this.folder(id, folderId);
    else if (folderId !== inboxFolderId) throw new MailError('invalid', '请先选择文件夹所属账号。');
    return this.workspace.getMessages(id, folderId, offset, filters);
  }

  getInboxMessageRefs(id: string | null, filters?: MailSearchFilters): InboxMessageRef[] {
    if (id !== null) this.account(id);
    return this.workspace.getInboxMessageRefs(id, filters);
  }

  syncInbox(id: string): Promise<void> {
    return this.queue(id, async () => {
      const account = this.workspace.getAccount(id);
      if (!account) return;
      try {
        const adapter = await this.adapter(account);
        await this.workspace.refreshInbox(id, (state, onBatch) => adapter.syncInbox(state, onBatch));
        this.workspace.completeSync(id);
      } catch (error) {
        const message = error instanceof MailError ? error.message : '无法完成收件箱同步，请检查本机设置后重试。';
        this.workspace.recordFolderFailure(id, inboxFolderId, message);
        this.workspace.recordFailure(id, error instanceof MailError && error.code === 'auth' ? 'reauthorize' : 'offline', message);
        if (!(error instanceof MailError)) throw error;
      }
    });
  }

  syncAccount(id: string, folderId?: string): Promise<MailAccount> {
    return this.withAccount(id, async (account) => {
      const adapter = await this.adapter(account);
      const folders = await adapter.listFolders();
      this.workspace.rememberFolders(id, folders);
      const targets = folderId === undefined ? folders : folders.filter((folder) => folder.id === folderId);
      if (targets.length === 0) throw new MailError('missing', '没有可同步的文件夹。');
      const failures: MailError[] = [];
      for (const folder of targets) {
        try {
          if (folder.id === inboxFolderId) {
            await this.workspace.refreshInbox(id, (state, onBatch) => adapter.syncInbox({
              ...state, cursor: undefined, fullySynced: true,
            }, onBatch));
          } else {
            await this.workspace.refreshFolder(id, folder.id, (onBatch) => adapter.scanFolder(folder, onBatch));
          }
        } catch (error) {
          if (!(error instanceof MailError)) throw error;
          this.workspace.recordFolderFailure(id, folder.id, error.message);
          failures.push(error);
        }
      }
      if (failures.length === targets.length) {
        throw failures.find(({ code }) => code === 'auth') ?? failures[0];
      }
      this.workspace.completeSync(id);
      return publicAccount(this.account(id));
    });
  }

  async getMailStorage(): Promise<MailStorageStats> {
    const quotas = new Map<string, { usedBytes: number; limitBytes?: number }>();
    await Promise.all(this.workspace.getAccounts().map(({ id }) => this.queue(id, async () => {
      const account = this.workspace.getAccount(id);
      if (!account) return;
      try {
        const quota = await (await this.adapter(account)).getStorageQuota?.();
        if (quota) quotas.set(id, quota);
      } catch (error) {
        if (!(error instanceof MailError)) throw error;
      }
    })));
    const stats = this.workspace.getMailStorage();
    return {
      databaseBytes: stats.databaseBytes,
      accounts: stats.accounts.map((account) => {
        const quota = quotas.get(account.accountId);
        return quota ? {
          ...account, mailBytes: quota.usedBytes, mailLimitBytes: quota.limitBytes ?? null, source: 'quota',
        } : account;
      }),
    };
  }

  async searchMail(input: MailSearchInput): Promise<MailSearchResult> {
    const accounts = input.accountId === null
      ? this.workspace.getAccounts()
      : [this.account(input.accountId)];
    const revision = ++this.searchRevision;
    this.onlineMessages.clear();

    const coverage = await Promise.all(accounts.map(async ({ id }): Promise<SearchCoverage> => {
      let requestedFolderName = '全部常用文件夹';
      try {
        return await this.withAccount(id, async (account) => {
          const folder = input.folderId === null ? null : this.folder(id, input.folderId);
          if (folder) requestedFolderName = folder.name;
          const adapter = await this.adapter(account);
          const { messages, ...range } = await adapter.search(input, folder, searchLimit);
          if (revision === this.searchRevision) {
            for (const message of messages) {
              this.onlineMessages.set(messageKey(id, message.folderId, message.id), { ...message, accountId: id });
            }
          }
          return { accountId: id, ...range };
        });
      } catch (error) {
        return {
          accountId: id, checkedFolders: [], notCheckedFolders: [requestedFolderName], limited: false,
          error: error instanceof MailError ? error.message : '未能检查此邮箱。请检查连接或重新授权。',
        };
      }
    }));

    const messages = revision === this.searchRevision
      ? [...this.onlineMessages.values()].sort((a, b) => b.receivedAt.localeCompare(a.receivedAt))
      : [];
    return { messages, coverage };
  }

  setRead(id: string, folderId: string, messageId: string, read: boolean): Promise<null> {
    return this.withAccount(id, async (account) => {
      this.message(id, folderId, messageId);
      await (await this.adapter(account)).setRead(folderId, messageId, read);
      this.cacheRead(account, folderId, new Set([messageId]), read);
      return null;
    });
  }

  async markInboxRead(refs: InboxMessageRef[]): Promise<MarkInboxReadResult> {
    const byAccount = new Map<string, Set<string>>();
    for (const { accountId, id } of refs) {
      let ids = byAccount.get(accountId);
      if (!ids) {
        ids = new Set();
        byAccount.set(accountId, ids);
      }
      ids.add(id);
    }

    const results = await Promise.all(Array.from(byAccount, async ([accountId, pending]) => {
      const updated: MarkInboxReadResult['updated'] = [];
      const failed: MarkInboxReadResult['failed'] = [];
      try {
        await this.withAccount(accountId, async (account) => {
          for (const id of pending) {
            if (this.cachedMessage(accountId, inboxFolderId, id)) continue;
            pending.delete(id);
            failed.push({ accountId, id, error: '此邮件已不在收件箱，请同步后重试。' });
          }
          if (!pending.size) return;

          await (await this.adapter(account)).markInboxRead([...pending], (outcomes) => {
            const confirmed = new Set<string>();
            for (const { id, error } of outcomes) if (!error) confirmed.add(id);
            if (confirmed.size) this.cacheRead(account, inboxFolderId, confirmed, true);
            for (const { id, error } of outcomes) {
              pending.delete(id);
              if (error) failed.push({ accountId, id, error });
              else updated.push({ accountId, id });
            }
          });
        });
      } catch (error) {
        if (!(error instanceof MailError)) throw error;
        for (const id of pending) failed.push({ accountId, id, error: error.message, code: error.code });
      }
      return { updated, failed };
    }));
    return {
      updated: results.flatMap(({ updated }) => updated),
      failed: results.flatMap(({ failed }) => failed),
    };
  }

  archiveMail(id: string, folderId: string, messageId: string): Promise<null> {
    return this.withAccount(id, async (account) => {
      this.message(id, folderId, messageId);
      await (await this.adapter(account)).archive(folderId, messageId);
      this.evictMessage(id, account.provider === 'gmail' ? inboxFolderId : folderId, messageId);
      return null;
    });
  }

  moveMail(id: string, folderId: string, messageId: string, targetFolderId: string): Promise<null> {
    return this.withAccount(id, async (account) => {
      this.message(id, folderId, messageId);
      const target = this.folder(id, targetFolderId);
      if (!target.canMoveTo || folderId === target.id) {
        throw new MailError('invalid', '请选择同一账号下其他可移动到的文件夹。');
      }
      await (await this.adapter(account)).move(folderId, messageId, target.id);
      this.evictMessage(id, folderId, messageId);
      return null;
    });
  }

  getMessage(id: string, messageId: string, folderId = inboxFolderId): Promise<MailDetail> {
    return this.withAccount(id, async (account) => {
      const message = this.message(id, folderId, messageId);
      const adapter = await this.adapter(account);
      const body = await adapter.readMessage(messageId, folderId, (html, images) => {
        const { formatMailHtml } = require('./mail-html') as typeof import('./mail-html');
        return formatMailHtml(html, images);
      });
      const text = body.text || (body.html ? mailHtmlToText(body.html) : '');
      return { ...body, text, message };
    });
  }

  async saveAttachment(id: string, messageId: string, attachmentId: string, folderId = inboxFolderId): Promise<boolean> {
    const attachment = await this.withAccount(id, async (account) => {
      this.message(id, folderId, messageId);
      return (await this.adapter(account)).readAttachment(messageId, attachmentId, folderId);
    });
    const name = basename(attachment.name).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
      .slice(0, 150).replace(/[. ]+$/, '');
    const path = await this.native.chooseAttachmentDestination(name || '附件');
    if (!path) return false;
    await writeFile(path, attachment.content);
    return true;
  }

  async pickAttachments(): Promise<PickedAttachment[]> {
    const selection = await this.native.chooseAttachments();
    const files = await Promise.all(selection.map(async (path) => {
      const metadata = await stat(path);
      if (!metadata.isFile() || metadata.size > attachmentLimit) {
        throw new MailError('invalid', '请选择可读取的文件，单个附件大小限 20 MiB。');
      }
      return { id: randomUUID(), path, name: basename(path), size: metadata.size };
    }));
    return files.map(({ id, path, name, size }) => {
      this.selectedFiles.set(id, { id, path, name, size });
      return { id, name, size };
    });
  }

  releaseAttachment(id: string): null {
    this.selectedFiles.delete(id);
    return null;
  }

  sendMail(input: SendMailInput): Promise<null> {
    return this.withAccount(input.accountId, async (account) => {
      const files = await Promise.all(input.attachments.map(async (id) => {
        const file = this.selectedFiles.get(id);
        if (!file) throw new MailError('invalid', '找不到选中的附件，请重新选择文件。');
        const metadata = await stat(file.path).catch(() => {
          throw new MailError('invalid', '无法读取选中的附件，请重新选择文件。');
        });
        if (!metadata.isFile() || metadata.size !== file.size) {
          throw new MailError('invalid', '附件已发生变化，请重新选择文件。');
        }
        return file;
      }));
      if (files.reduce((sum, file) => sum + file.size, 0) > attachmentLimit) {
        throw new MailError('invalid', '一封邮件的附件总大小限 20 MiB。');
      }

      const adapter = await this.adapter(account);
      let reply: OutgoingMail['reply'];
      if (input.replyToMessageId) {
        const folderId = input.replyToFolderId ?? inboxFolderId;
        this.message(account.id, folderId, input.replyToMessageId);
        const original = await adapter.readMessage(input.replyToMessageId, folderId);
        reply = { messageId: original.messageId, references: original.references, threadId: original.threadId };
      }
      await adapter.send({
        from: { address: account.email, name: account.name },
        to: input.to, cc: input.cc ?? [], bcc: input.bcc ?? [],
        subject: input.subject, text: input.text,
        attachments: files.map(({ name, path }) => ({ name, path })),
        reply,
      });
      for (const id of input.attachments) this.releaseAttachment(id);
      return null;
    });
  }

  private account(id: string): StoredAccount {
    const account = this.workspace.getAccount(id);
    if (!account) throw new MailError('missing', '该账号已移除。');
    return account;
  }

  private folder(id: string, folderId: string): MailFolder {
    const folder = this.getFolders(id).find(({ id }) => id === folderId);
    if (!folder) throw new MailError('missing', '此文件夹已不可用，请重新选择。');
    return folder;
  }

  private message(id: string, folderId: string, messageId: string): MailSummary {
    const message = this.cachedMessage(id, folderId, messageId);
    if (!message) throw new MailError('missing', '此邮件已不在当前列表，请同步或重新搜索后重试。');
    return message;
  }

  private cachedMessage(id: string, folderId: string, messageId: string): MailSummary | undefined {
    return this.onlineMessages.get(messageKey(id, folderId, messageId))
      ?? this.workspace.getMessage(id, folderId, messageId);
  }

  private cacheRead(account: StoredAccount, folderId: string, ids: ReadonlySet<string>, read: boolean): void {
    const sharedFolders = account.provider === 'gmail';
    this.workspace.setCachedRead(account.id, sharedFolders ? null : folderId, ids, read);
    for (const message of this.onlineMessages.values()) {
      if (message.accountId === account.id && ids.has(message.id) && (sharedFolders || message.folderId === folderId)) {
        message.unread = !read;
      }
    }
  }

  private evictMessage(id: string, folderId: string, messageId: string): void {
    this.workspace.removeCachedMessage(id, folderId, messageId);
    this.onlineMessages.delete(messageKey(id, folderId, messageId));
  }

  private async oauthClient(provider: OAuthProviderId): Promise<OAuthClientConfiguration> {
    const stored = await this.workspace.getCredential(oauthStorageKey(provider));
    if (!stored) {
      throw new MailError('config', '请先在添加账号中配置该服务商的桌面 OAuth 客户端。');
    }
    return JSON.parse(stored) as OAuthClientConfiguration;
  }

  private async adapter(
    account: StoredAccount,
    candidate?: AccountCredential,
    accessToken?: string,
  ): Promise<MailAdapter> {
    let credential = candidate;
    if (!credential) {
      const stored = await this.workspace.getCredential(account.id);
      if (!stored) throw new MailError('auth', '此账号需要重新授权。');
      credential = JSON.parse(stored) as AccountCredential;
    }

    if (isOAuth(account.provider) && credential.kind === 'oauth') {
      const provider = account.provider;
      const auth = credential;
      const tokenAccess = async () => {
        const configuration = await this.oauthClient(provider);
        if (auth.clientId !== configuration.clientId) {
          throw new MailError('auth', '桌面 OAuth 客户端已更换，请重新授权此账号。');
        }
        const access = await oauth().acquireAccess(provider, configuration, auth.state);
        if (access.state) {
          await this.workspace.setCredential(account.id, JSON.stringify({ ...auth, state: access.state }));
        }
        return access.accessToken;
      };
      let token = accessToken ? Promise.resolve(accessToken) : undefined;
      const getToken = () => token ??= tokenAccess();
      if (provider === 'gmail') {
        const { createGmailAdapter } = require('./adapters/gmail') as typeof import('./adapters/gmail');
        return createGmailAdapter(getToken);
      }
      return imap().createImapAdapter(account.connection!, async () => ({ kind: 'oauth', accessToken: await getToken() }));
    }

    if (credential.kind !== 'password' || !account.connection) {
      throw new MailError('auth', '此账号需要重新授权。');
    }
    const password = credential;
    return imap().createImapAdapter(account.connection, async () => password);
  }

  private withAccount<T>(id: string, work: (account: StoredAccount) => Promise<T>): Promise<T> {
    return this.queue(id, async () => {
      const account = this.account(id);
      try {
        return await work(account);
      } catch (error) {
        if (error instanceof MailError && (error.code === 'auth' || error.code === 'network')) {
          this.workspace.recordFailure(id, error.code === 'auth' ? 'reauthorize' : 'offline', error.message);
        }
        throw error;
      }
    });
  }

  private async queue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.operations.get(key);
    const operation = previous ? previous.then(work, work) : Promise.resolve().then(work);
    this.operations.set(key, operation);
    try {
      return await operation;
    } finally {
      if (this.operations.get(key) === operation) this.operations.delete(key);
    }
  }
}
