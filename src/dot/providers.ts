import { convert } from 'html-to-text';
import { MailError } from '../main/adapter';
import type { MailAdapter } from '../main/adapter';
import { createGmailAdapter, getGmailAddress } from '../main/adapters/gmail';
import { createImapAdapter } from '../main/adapters/imap';
import type { DotGrant, DotOAuthMailbox } from '../shared/dot';
import { createOutlookReader, outlookIdentity } from './outlook-reader';

type OAuthProvider = DotOAuthMailbox['provider'];
type DotReader = Pick<MailAdapter, 'listFolders' | 'search' | 'readMessage'>;

export interface ProviderSettings {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
}

const googleReadonly = 'https://www.googleapis.com/auth/gmail.readonly';
const microsoftLogin = 'https://login.microsoftonline.com/common/oauth2/v2.0';
const oauth = {
  gmail: {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    scopes: [googleReadonly],
  },
  outlook: {
    authorize: microsoftLogin + '/authorize',
    token: microsoftLogin + '/token',
    scopes: ['https://graph.microsoft.com/Mail.Read', 'https://graph.microsoft.com/User.Read', 'offline_access'],
  },
} as const;

export function providerOAuthSettings(origin: string, env: NodeJS.ProcessEnv): Partial<Record<OAuthProvider, ProviderSettings>> {
  const settings: Partial<Record<OAuthProvider, ProviderSettings>> = {};
  for (const provider of ['gmail', 'outlook'] as const) {
    const prefix = 'MAILMANAGER_DOT_' + provider.toUpperCase();
    const clientId = env[prefix + '_CLIENT_ID']?.trim();
    const clientSecret = env[prefix + '_CLIENT_SECRET']?.trim();
    if (clientId && clientSecret) {
      settings[provider] = { clientId, clientSecret, redirectUri: new URL('/oauth/' + provider + '/callback', origin).href };
    }
  }
  return settings;
}

export function authorizationUrl(mailbox: DotOAuthMailbox, settings: ProviderSettings, state: string, challenge: string): string {
  const definition = oauth[mailbox.provider];
  const url = new URL(definition.authorize);
  url.search = new URLSearchParams({
    client_id: settings.clientId,
    redirect_uri: settings.redirectUri,
    response_type: 'code',
    scope: definition.scopes.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    login_hint: mailbox.email,
    prompt: 'consent',
    ...(mailbox.provider === 'gmail' ? { access_type: 'offline', include_granted_scopes: 'false' } : {}),
  }).toString();
  return url.href;
}

function checkScopes(provider: OAuthProvider, scope: string): void {
  const normalize = (value: string) => provider === 'outlook'
    ? value.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//u, '') : value;
  const allowed = new Set(oauth[provider].scopes.map(normalize));
  const granted = new Set(scope.trim().split(/\s+/u).map(normalize));
  const required = [...allowed].filter(value => value !== 'offline_access');
  if ([...granted].some(value => !allowed.has(value)) || required.some(value => !granted.has(value))) {
    throw new MailError('auth', '邮箱服务商返回的授权范围与 Dot 只读权限不符，请重新授权。');
  }
}

async function exchangeToken(
  provider: OAuthProvider, settings: ProviderSettings, flow: { code: string; verifier: string } | { refreshToken: string },
): Promise<TokenResponse & { access_token: string }> {
  const definition = oauth[provider];
  const codeFlow = 'code' in flow;
  const parameters = new URLSearchParams({
    client_id: settings.clientId,
    client_secret: settings.clientSecret,
    ...(codeFlow
      ? { grant_type: 'authorization_code', code: flow.code, code_verifier: flow.verifier, redirect_uri: settings.redirectUri }
      : { grant_type: 'refresh_token', refresh_token: flow.refreshToken }),
    ...(provider === 'outlook' ? { scope: definition.scopes.join(' ') } : {}),
  });
  let response: Response;
  let result: TokenResponse;
  try {
    response = await fetch(definition.token, {
      method: 'POST', body: parameters, redirect: 'error', signal: AbortSignal.timeout(20_000),
    });
    result = await response.json() as TokenResponse;
  } catch {
    throw new MailError('network', '无法完成 Dot 邮箱授权，请稍后重试。');
  }
  if (!response.ok) {
    if (result?.error === 'invalid_client' || result?.error === 'unauthorized_client') {
      throw new MailError('config', 'Dot 的邮箱授权客户端配置无效。');
    }
    if (response.status === 429 || response.status >= 500) {
      throw new MailError('network', '邮箱授权服务暂时不可用，请稍后重试。');
    }
    throw new MailError('auth', '邮箱服务商拒绝授权或授权已失效，请在 Dot 账号设置中重新授权。');
  }
  if (typeof result?.access_token !== 'string' || !result.access_token) {
    throw new MailError('auth', '邮箱服务商未返回有效的只读访问凭据。');
  }
  if (typeof result.scope === 'string') checkScopes(provider, result.scope);
  return { ...result, access_token: result.access_token };
}

export async function redeemAuthorization(
  mailbox: DotOAuthMailbox, settings: ProviderSettings, code: string, verifier: string,
): Promise<string> {
  const token = await exchangeToken(mailbox.provider, settings, { code, verifier });
  if (typeof token.refresh_token !== 'string' || !token.refresh_token) {
    throw new MailError('auth', '邮箱服务商未返回离线授权，请在浏览器重新完成同意。');
  }
  const identities = mailbox.provider === 'gmail'
    ? [await getGmailAddress(token.access_token)] : await outlookIdentity(token.access_token);
  if (!identities.some(email => email.trim().toLowerCase() === mailbox.email.trim().toLowerCase())) {
    throw new MailError('auth', '浏览器选中的邮箱与桌面账号不一致，请为原邮箱重新授权。');
  }
  return token.refresh_token;
}

function dotReadMethods(adapter: DotReader): DotReader {
  return {
    async listFolders() {
      return (await adapter.listFolders()).map(folder => ({ ...folder, canMoveFrom: false, canMoveTo: false }));
    },
    search(filters, folder, limit) {
      return adapter.search(filters, folder, limit);
    },
    async readMessage(id, folderId) {
      const { html, ...message } = await adapter.readMessage(id, folderId);
      if (!message.text && html) {
        message.text = convert(html, {
          wordwrap: false,
          selectors: [{ selector: 'img', format: 'skip' }, { selector: 'a', options: { ignoreHref: true } }],
        });
      }
      return message;
    },
  };
}

export function createDotReader(
  grant: DotGrant, settings: ProviderSettings | undefined, rotate: (refreshToken: string) => void,
): DotReader {
  if (grant.kind === 'imap') {
    const adapter = createImapAdapter({ username: grant.username, imap: grant.server, smtp: grant.server },
      async () => ({ kind: 'password', password: grant.password }));
    return dotReadMethods(adapter);
  }
  if (!settings) throw new MailError('config', 'Dot 云端尚未配置此邮箱的只读授权客户端。');

  const { provider } = grant;
  const configuration = settings;
  let refreshToken = grant.refreshToken;
  let active: { token: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  function getAccessToken(): Promise<string> {
    if (active && active.expiresAt > Date.now()) return Promise.resolve(active.token);
    return pending ??= exchangeToken(provider, configuration, { refreshToken }).then(result => {
      if (typeof result.refresh_token === 'string' && result.refresh_token && result.refresh_token !== refreshToken) {
        rotate(result.refresh_token);
        refreshToken = result.refresh_token;
      }
      const seconds = Number(result.expires_in);
      const lifetime = Number.isFinite(seconds) ? Math.max(0, seconds - 60) * 1000 : 0;
      active = { token: result.access_token, expiresAt: Date.now() + lifetime };
      return result.access_token;
    }).finally(() => { pending = undefined; });
  }
  const adapter = provider === 'gmail' ? createGmailAdapter(getAccessToken) : createOutlookReader(getAccessToken);
  return dotReadMethods(adapter);
}
