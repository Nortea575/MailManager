import { shell } from 'electron';
import type { DotImapGrant, DotMailbox, DotOAuthMailbox, DotServiceState, DotSettingsState } from '../shared/dot';
import type { OAuthProviderId } from '../shared/mail';
import { MailError } from './adapter';
import { field } from './validation';
import type { Workspace } from './workspace';

const connectionKey = 'system:dot-connection';
const grantKey = (id: string) => 'system:dot-grant:' + id;

type DotConnection = { origin: string; token: string };

export class DotClient {
  constructor(private readonly workspace: Workspace) {}

  async getSettings(): Promise<DotSettingsState> {
    const connection = await this.getConnection();
    if (!connection) return { origin: null };

    try {
      return { origin: connection.origin, service: await this.readState(connection) };
    } catch (error) {
      if (!(error instanceof MailError)) throw error;
      return { origin: connection.origin, issue: error.message };
    }
  }

  async connect(address: unknown, secret: unknown): Promise<DotSettingsState> {
    const input = field(address, 'Dot 服务地址', 2048);
    const token = field(secret, 'Dot 管理密钥', 2048);
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new MailError('invalid', '请输入完整的 Dot HTTPS 服务地址。');
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new MailError('invalid', 'Dot 服务地址应为 HTTPS 主机及端口。');
    }
    if (!/^[\x21-\x7e]{32,2048}$/.test(token)) throw new MailError('invalid', '请检查 Dot 管理密钥。');

    const previous = await this.getConnection();
    if (previous && previous.origin !== url.origin) {
      const state = await this.readState(previous);
      if (state.shared.length || state.pending.length) {
        throw new MailError('invalid', '请先撤销当前 Dot 服务上的邮箱授权，再切换服务地址。');
      }
    }

    const connection = { origin: url.origin, token };
    const service = await this.readState(connection);
    await this.workspace.setCredential(connectionKey, JSON.stringify(connection));
    for (const id of [...service.shared.map((account) => account.id), ...service.pending]) {
      if (this.workspace.getAccount(id)) await this.workspace.setCredential(grantKey(id), connection.origin);
    }
    return { origin: connection.origin, service };
  }

  async share(idValue: unknown): Promise<'shared' | 'authorizing'> {
    const id = field(idValue, '账号 ID', 100);
    const connection = await this.requireConnection();
    const account = this.workspace.getAccount(id);
    if (!account) throw new MailError('missing', '此邮箱已从应用中移除。');

    const mailbox = { id, name: account.name, email: account.email };
    if (account.provider === 'gmail' || account.provider === 'outlook') {
      const grant: DotOAuthMailbox = { ...mailbox, provider: account.provider };
      await this.workspace.setCredential(grantKey(id), connection.origin);
      const response = await this.request(connection, '/manage/authorize/' + encodeURIComponent(id), 'POST', grant);
      const { url } = await this.readJson<{ url: unknown }>(response);
      await this.openConsent(grant.provider, url);
      return 'authorizing';
    }

    const secret = await this.workspace.getCredential(id);
    const credential = secret ? JSON.parse(secret) as { kind?: unknown; password?: unknown } : undefined;
    if (!account.connection || credential?.kind !== 'password' || typeof credential.password !== 'string') {
      throw new MailError('auth', '请先重新授权此邮箱，再向 Dot 开放。');
    }
    const grant: DotImapGrant = {
      ...mailbox, kind: 'imap', provider: account.provider, server: account.connection.imap,
      username: account.connection.username, password: credential.password,
    };
    await this.workspace.setCredential(grantKey(id), connection.origin);
    await this.request(connection, '/manage/accounts/' + encodeURIComponent(id), 'PUT', grant);
    return 'shared';
  }

  async revoke(idValue: unknown): Promise<null> {
    const id = field(idValue, '账号 ID', 100);
    const connection = await this.requireConnection();
    await this.request(connection, '/manage/accounts/' + encodeURIComponent(id), 'DELETE');
    this.workspace.removeCredential(grantKey(id));
    return null;
  }

  async revokeBeforeRemoving(id: string): Promise<void> {
    const grant = await this.workspace.getCredential(grantKey(id));
    if (!grant) return;
    const connection = await this.getConnection();
    if (connection?.origin === grant) {
      await this.request(connection, '/manage/accounts/' + encodeURIComponent(id), 'DELETE');
    }
    this.workspace.removeCredential(grantKey(id));
  }

  private async getConnection(): Promise<DotConnection | undefined> {
    const value = await this.workspace.getCredential(connectionKey);
    if (value) return JSON.parse(value) as DotConnection;
  }

  private async requireConnection(): Promise<DotConnection> {
    const connection = await this.getConnection();
    if (!connection) throw new MailError('config', '请先连接 Dot 服务。');
    return connection;
  }

  private async request(connection: DotConnection, path: string, method = 'GET', body?: DotMailbox): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(connection.origin + path, {
        method, headers: { Authorization: 'Bearer ' + connection.token, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body), redirect: 'error',
        signal: AbortSignal.timeout(12000),
      });
    } catch {
      throw new MailError('network', '无法连接 Dot 服务。请检查地址、证书和服务状态。');
    }
    if (response.status === 401 || response.status === 403) throw new MailError('auth', 'Dot 管理密钥校验失败。');
    if (response.status === 409) throw new MailError('config', 'Dot 服务尚未配置此邮箱的只读授权。');
    if (!response.ok) throw new MailError('network', 'Dot 服务未完成此操作，请刷新后重试。');
    return response;
  }

  private async readState(connection: DotConnection): Promise<DotServiceState> {
    const state = await this.readJson<Partial<DotServiceState>>(await this.request(connection, '/manage/state'));
    if (!Array.isArray(state.shared) || !Array.isArray(state.pending) ||
        state.shared.some((account) => !account || typeof account.id !== 'string' || typeof account.name !== 'string' ||
          typeof account.email !== 'string' || !['qq', 'netease', 'xjtu', 'outlook', 'gmail', 'custom'].includes(account.provider)) ||
        state.pending.some((id) => typeof id !== 'string') ||
        typeof state.oauth?.gmail !== 'boolean' || typeof state.oauth.outlook !== 'boolean') {
      throw new MailError('network', '该地址未返回可识别的 Dot 服务信息。');
    }
    return {
      shared: state.shared.map(({ id, provider, name, email }) => ({ id, provider, name, email })),
      pending: state.pending, oauth: { gmail: state.oauth.gmail, outlook: state.oauth.outlook },
    };
  }

  private async readJson<T extends object>(response: Response): Promise<T> {
    try {
      const value: unknown = await response.json();
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as T;
    } catch {
      throw new MailError('network', '该地址未返回可识别的 Dot 服务信息。');
    }
    throw new MailError('network', '该地址未返回可识别的 Dot 服务信息。');
  }

  private async openConsent(provider: OAuthProviderId, value: unknown): Promise<void> {
    if (typeof value !== 'string') throw new MailError('auth', 'Dot 服务未返回有效的邮箱授权地址。');
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new MailError('auth', 'Dot 服务未返回有效的邮箱授权地址。');
    }
    const authority = provider === 'gmail' ? 'https://accounts.google.com' : 'https://login.microsoftonline.com';
    const endpoint = provider === 'gmail' ? '/o/oauth2/v2/auth' : '/common/oauth2/v2.0/authorize';
    if (url.origin !== authority || url.pathname !== endpoint || url.username || url.password) {
      throw new MailError('auth', 'Dot 服务未返回有效的邮箱授权地址。');
    }
    await shell.openExternal(url.href);
  }
}
