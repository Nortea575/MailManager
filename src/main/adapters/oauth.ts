import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { OAuthProviderId } from '../../shared/mail';
import { MailError, type OAuthAccess, type OAuthAuthorization, type OAuthClientConfiguration } from '../adapter';

const gmailScope = 'https://www.googleapis.com/auth/gmail.modify';
const outlookScopes = [
  'https://outlook.office.com/IMAP.AccessAsUser.All',
  'https://outlook.office.com/SMTP.Send',
];
const authorizationTimeout = 5 * 60_000;
const msal = () => require('@azure/msal-node') as typeof import('@azure/msal-node');

interface GoogleTokenResponse {
  access_token?: string;
  refresh_token?: string;
  scope?: string;
  error?: string;
}

async function receiveCode(
  provider: OAuthProviderId,
  openExternal: (url: string) => Promise<void>,
  getUrl: (redirectUri: string, state: string, challenge: string) => string | Promise<string>,
) {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(32).toString('base64url');
  const isGoogle = provider === 'gmail';
  const host = isGoogle ? '127.0.0.1' : 'localhost';
  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: MailError) => void;
  const code = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'text/plain; charset=utf-8');
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');

    const target = URL.parse(request.url ?? '', `http://${host}`);
    if (target?.pathname !== '/' || request.method !== (isGoogle ? 'GET' : 'POST')) {
      response.writeHead(404).end();
      return;
    }

    const finish = (parameters: URLSearchParams) => {
      const states = parameters.getAll('state');
      const codes = parameters.getAll('code');
      if (states.length !== 1 || states[0] !== state || codes.length > 1) {
        response.writeHead(400).end('授权回调无效。');
        return;
      }
      const authorizationCode = codes[0];
      if (parameters.has('error') || !authorizationCode) {
        response.end('授权未完成。请返回 MailManager 重试。', () => {
          rejectCode(new MailError('auth', '授权未完成，请在浏览器中重新授权。'));
        });
        return;
      }
      response.end('已收到授权。请返回 MailManager。', () => resolveCode(authorizationCode));
    };

    if (isGoogle) {
      finish(target.searchParams);
      return;
    }

    if (request.headers['content-type']?.split(';')[0].trim() !== 'application/x-www-form-urlencoded') {
      response.writeHead(415).end();
      return;
    }
    let form = '';
    request.setEncoding('utf8');
    request.on('data', (chunk: string) => {
      form += chunk;
      if (form.length > 16_384) request.destroy();
    });
    request.on('end', () => finish(new URLSearchParams(form)));
    request.on('error', () => response.destroy());
  });

  const timeout = setTimeout(() => {
    rejectCode(new MailError('auth', '授权已超时，请重新打开浏览器授权。'));
  }, authorizationTimeout);

  try {
    const open = async () => {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const redirectUri = `http://${host}:${port}`;
      const url = await getUrl(redirectUri, state, challenge);
      if (server.listening) await openExternal(url);
      return redirectUri;
    };
    const [redirectUri, authorizationCode] = await Promise.all([open(), code]);
    return { redirectUri, authorizationCode, verifier };
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}

async function requestGoogleToken(config: OAuthClientConfiguration, fields: Record<string, string>) {
  const body = new URLSearchParams({ client_id: config.clientId, ...fields });
  if (config.clientSecret) body.set('client_secret', config.clientSecret);
  let response: Response;
  let tokens: GoogleTokenResponse;
  try {
    response = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST', body, signal: AbortSignal.timeout(30_000), redirect: 'error',
    });
    tokens = await response.json() as GoogleTokenResponse;
  } catch {
    throw new MailError('network', '无法连接 Google 授权服务，请稍后重试。');
  }

  if (tokens?.error === 'invalid_client' || tokens?.error === 'unauthorized_client' || tokens?.error === 'invalid_request') {
    throw new MailError('config', 'Google 拒绝了客户端配置，请检查桌面应用的客户端 ID 和客户端密钥。');
  }
  if (tokens?.error === 'invalid_grant' || response.status === 401) {
    throw new MailError('auth', 'Google 授权已失效，请重新授权。');
  }
  if (!response.ok || !tokens?.access_token) {
    throw new MailError('network', 'Google 授权服务暂时无法签发访问令牌。');
  }
  const granted = tokens.scope?.split(/\s+/);
  if ((granted || fields.grant_type === 'authorization_code') && !granted?.includes(gmailScope)) {
    throw new MailError('auth', 'Gmail 未授予更新邮件状态所需的权限，请重新授权。');
  }
  return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token };
}

function outlookClient(config: OAuthClientConfiguration) {
  const { PublicClientApplication } = msal();
  return new PublicClientApplication({
    auth: { clientId: config.clientId, authority: 'https://login.microsoftonline.com/consumers' },
  });
}

function outlookAuthorizationError(error: unknown) {
  if (error instanceof MailError) return error;
  const code = typeof error === 'object' && error !== null && 'errorCode' in error ? error.errorCode : '';
  if (code === 'invalid_client' || code === 'unauthorized_client' || code === 'invalid_scope') {
    return new MailError('config', 'Microsoft 拒绝了客户端配置，请检查应用注册、回调地址和权限。');
  }
  if (error instanceof msal().InteractionRequiredAuthError || code === 'invalid_grant' || code === 'access_denied') {
    return new MailError('auth', 'Microsoft 授权需要重新确认，请重新授权。');
  }
  return new MailError('network', '无法完成与 Microsoft 授权服务的连接，请稍后重试。');
}

function readOAuthState(state: string): { refreshToken?: string; scope?: string; homeAccountId?: string; cache?: string } {
  try {
    const parsed: unknown = JSON.parse(state);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  throw new MailError('auth', '本机的邮箱授权记录无法读取，请重新授权。');
}

export async function authorize(
  provider: OAuthProviderId,
  config: OAuthClientConfiguration,
  openExternal: (url: string) => Promise<void>,
  loginHint?: string,
): Promise<OAuthAuthorization> {
  if (provider === 'gmail') {
    const { redirectUri, authorizationCode, verifier } = await receiveCode(provider, openExternal, (uri, state, challenge) => {
      const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
      url.search = new URLSearchParams({
        client_id: config.clientId, redirect_uri: uri, response_type: 'code', scope: gmailScope,
        access_type: 'offline', prompt: 'select_account consent', state,
        code_challenge: challenge, code_challenge_method: 'S256',
      }).toString();
      if (loginHint) url.searchParams.set('login_hint', loginHint);
      return url.toString();
    }).catch((error: unknown) => {
      if (error instanceof MailError) throw error;
      throw new MailError('network', '无法启动 Gmail 浏览器授权，请稍后重试。');
    });
    const { accessToken, refreshToken } = await requestGoogleToken(config, {
      grant_type: 'authorization_code', code: authorizationCode, redirect_uri: redirectUri, code_verifier: verifier,
    });
    if (!refreshToken) throw new MailError('auth', 'Google 未提供持续访问授权，请重新授权。');
    const { getGmailAddress } = require('./gmail') as typeof import('./gmail');
    const email = await getGmailAddress(accessToken);
    return { email, identity: email.toLowerCase(), accessToken, state: JSON.stringify({ refreshToken, scope: gmailScope }) };
  }

  try {
    const { ResponseMode } = msal();
    const client = outlookClient(config);
    const nonce = randomBytes(32).toString('base64url');
    const { redirectUri, authorizationCode, verifier } = await receiveCode(provider, openExternal, (uri, state, challenge) => {
      return client.getAuthCodeUrl({
        scopes: outlookScopes, redirectUri: uri, loginHint, state, nonce,
        prompt: loginHint ? undefined : 'select_account',
        responseMode: ResponseMode.FORM_POST, codeChallenge: challenge, codeChallengeMethod: 'S256',
      });
    });
    const result = await client.acquireTokenByCode({
      scopes: outlookScopes, redirectUri, code: authorizationCode, codeVerifier: verifier, nonce,
    });
    const account = result.account;
    if (!account?.username || !result.accessToken) throw new MailError('auth', 'Microsoft 未返回已授权的邮箱账号。');
    const homeAccountId = account.homeAccountId;
    const cache = client.getTokenCache().serialize();
    return {
      email: account.username, identity: homeAccountId, accessToken: result.accessToken,
      state: JSON.stringify({ homeAccountId, cache }),
    };
  } catch (error) {
    throw outlookAuthorizationError(error);
  }
}

export async function acquireAccess(
  provider: OAuthProviderId,
  config: OAuthClientConfiguration,
  state: string,
): Promise<OAuthAccess> {
  const stored = readOAuthState(state);
  if (provider === 'gmail') {
    const { refreshToken } = stored;
    if (typeof refreshToken !== 'string' || !refreshToken) {
      throw new MailError('auth', '本机的 Gmail 授权记录无法读取，请重新授权。');
    }
    if (stored.scope !== gmailScope) {
      throw new MailError('auth', 'Gmail 需要重新授权以启用已读标记、归档和移动邮件。');
    }
    const refreshed = await requestGoogleToken(config, { grant_type: 'refresh_token', refresh_token: refreshToken });
    if (refreshed.refreshToken && refreshed.refreshToken !== refreshToken) {
      return {
        accessToken: refreshed.accessToken,
        state: JSON.stringify({ refreshToken: refreshed.refreshToken, scope: gmailScope }),
      };
    }
    return { accessToken: refreshed.accessToken };
  }

  const { homeAccountId, cache } = stored;
  if (typeof homeAccountId !== 'string' || !homeAccountId || typeof cache !== 'string' || !cache) {
    throw new MailError('auth', '本机的 Microsoft 授权记录无法读取，请重新授权。');
  }
  try {
    const client = outlookClient(config);
    const tokenCache = client.getTokenCache();
    tokenCache.deserialize(cache);
    const account = await tokenCache.getAccountByHomeId(homeAccountId);
    if (!account) throw new MailError('auth', 'Microsoft 的账号授权已失效，请重新授权。');
    const result = await client.acquireTokenSilent({ scopes: outlookScopes, account });
    if (!result.accessToken) throw new MailError('auth', 'Microsoft 未签发邮件访问令牌，请重新授权。');
    const serialized = tokenCache.serialize();
    return {
      accessToken: result.accessToken,
      state: serialized === cache ? undefined : JSON.stringify({ homeAccountId, cache: serialized }),
    };
  } catch (error) {
    throw outlookAuthorizationError(error);
  }
}
