import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { DotServiceState } from '../shared/dot';
import { DotEvents } from './events';
import { accountId, imapGrant, InputError, oauthMailbox } from './input';
import { DotMail } from './mail';
import { DotMcp } from './mcp';
import { authorizationUrl, providerOAuthSettings, redeemAuthorization } from './providers';
import { DotStore } from './store';
import { defaultWebhookPost, type WebhookPost } from './webhook';

const prefix = 'MAILMANAGER_DOT_';
const scope = 'mail.read';
const metadataPath = '/.well-known/oauth-protected-resource/mcp';

export interface DotConfig {
  origin: string;
  storageKey: Buffer;
  managementToken: string;
  issuer: string;
  jwks: URL;
  subject: string;
  database: string;
  bind: string;
  port: number;
  version: string;
  oauth: ReturnType<typeof providerOAuthSettings>;
  tls?: { cert: Buffer; key: Buffer };
}

function httpsUrl(input: string, key: string): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Invalid ' + prefix + key + '.');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new Error('Invalid ' + prefix + key + '.');
  return url;
}

export function dotConfig(env: NodeJS.ProcessEnv = process.env): DotConfig {
  function required(key: string): string {
    const value = env[prefix + key]?.trim();
    if (!value) throw new Error('Set ' + prefix + key + '.');
    return value;
  }
  const originUrl = httpsUrl(required('ORIGIN'), 'ORIGIN');
  const issuer = required('OAUTH_ISSUER');
  const issuerUrl = httpsUrl(issuer, 'OAUTH_ISSUER');
  if (originUrl.pathname !== '/' || originUrl.search || issuerUrl.search) throw new Error('Invalid Dot origin or OAuth issuer.');
  const storageKeyText = required('STORAGE_KEY');
  const storageKey = Buffer.from(storageKeyText, 'base64');
  if (storageKey.length !== 32 || storageKey.toString('base64') !== storageKeyText) {
    throw new Error(prefix + 'STORAGE_KEY must be a 32-byte key encoded in standard Base64.');
  }
  const managementToken = required('MANAGEMENT_TOKEN');
  if (!/^[!-~]{32,4096}$/.test(managementToken)) throw new Error(prefix + 'MANAGEMENT_TOKEN must be at least 32 printable ASCII characters without spaces.');
  const certFile = env[prefix + 'TLS_CERT_FILE'];
  const keyFile = env[prefix + 'TLS_KEY_FILE'];
  if (Boolean(certFile) !== Boolean(keyFile)) throw new Error('Set both Dot TLS certificate and key files.');
  const bind = env[prefix + 'BIND'] || '127.0.0.1';
  if (!certFile && !['127.0.0.1', '::1', 'localhost'].includes(bind)) throw new Error('Without TLS, Dot must bind to loopback.');
  const port = Number(env[prefix + 'PORT'] || '8787');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid ' + prefix + 'PORT.');
  const origin = originUrl.origin;
  return {
    origin, storageKey, managementToken, issuer, bind, port,
    jwks: httpsUrl(required('OAUTH_JWKS_URL'), 'OAUTH_JWKS_URL'),
    subject: required('OAUTH_SUBJECT'), database: env[prefix + 'DATABASE'] || 'dot.sqlite3',
    version: env[prefix + 'VERSION'] || env.npm_package_version || '0.3.0',
    oauth: providerOAuthSettings(origin, env),
    tls: certFile && keyFile ? { cert: readFileSync(certFile), key: readFileSync(keyFile) } : undefined,
  };
}

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function json(response: ServerResponse, status: number, value: object): void {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function bearer(request: IncomingMessage): string | undefined {
  return /^Bearer ([!-~]{1,8192})$/i.exec(request.headers.authorization ?? '')?.[1];
}

async function body(request: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) {
    throw new HttpError(415, 'Expected application/json.');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > 64 * 1024) {
      request.resume();
      throw new HttpError(413, 'Request is too large.');
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'Invalid JSON.');
  }
}

export async function createDotServer(config: DotConfig, postWebhook: WebhookPost = defaultWebhookPost) {
  const { createRemoteJWKSet, jwtVerify } = await import('jose');
  const jwks = createRemoteJWKSet(config.jwks);
  const management = createHash('sha256').update(config.managementToken).digest();
  const resource = config.origin + '/mcp';
  const challenge = 'Bearer resource_metadata="' + config.origin + metadataPath + '", scope="' + scope + '"';
  const store = new DotStore(config.database, config.storageKey);
  const mail = new DotMail(store, config.oauth);
  const events = new DotEvents(mail, postWebhook);
  const mcp = new DotMcp(mail, events, config.version);
  const handle = (request: IncomingMessage, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    void route(request, response).catch((error: unknown) => {
      if (response.destroyed || response.writableEnded) return;
      if (error instanceof HttpError) json(response, error.status, { error: error.message });
      else if (error instanceof InputError) json(response, 400, { error: error.message });
      else json(response, 500, { error: 'MailManager Dot could not complete the request.' });
    });
  };

  let server: ReturnType<typeof createServer> | ReturnType<typeof createSecureServer>;
  try {
    server = config.tls ? createSecureServer({ ...config.tls, minVersion: 'TLSv1.2' }, handle) : createServer(handle);
  } catch (error) {
    store.close();
    throw error;
  }
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;

  async function route(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const method = request.method;
    const url = new URL(request.url ?? '/', config.origin);
    if (url.origin !== config.origin || (request.headers.origin !== undefined && request.headers.origin !== config.origin)) {
      throw new HttpError(403, 'Request origin is not allowed.');
    }
    if (method === 'GET' && url.pathname === '/healthz') {
      json(response, 200, { status: 'ready', version: config.version });
      return;
    }
    if (method === 'GET' && (url.pathname === metadataPath || url.pathname === '/.well-known/oauth-protected-resource')) {
      json(response, 200, {
        resource, authorization_servers: [config.issuer], scopes_supported: [scope], bearer_methods_supported: ['header'],
      });
      return;
    }
    if (url.pathname.startsWith('/manage/')) {
      const token = bearer(request);
      if (!token || !timingSafeEqual(management, createHash('sha256').update(token).digest())) {
        throw new HttpError(401, 'Management authentication required.');
      }
      await manage(request, response, url.pathname);
      return;
    }
    if (url.pathname === '/mcp') {
      if (method !== 'POST') {
        response.setHeader('Allow', 'POST');
        throw new HttpError(405, 'Only POST is supported for this MCP transport.');
      }
      const token = bearer(request);
      let granted = false;
      try {
        if (!token || !token.includes('.')) throw new Error('Bearer authentication required.');
        const { payload } = await jwtVerify(token, jwks, {
          issuer: config.issuer, audience: resource, subject: config.subject,
          requiredClaims: ['exp', 'iss', 'aud', 'sub'], algorithms: ['RS256', 'PS256', 'ES256', 'EdDSA'],
        });
        granted = typeof payload.scope === 'string' && payload.scope.split(/\s+/).includes(scope);
      } catch {
        response.setHeader('WWW-Authenticate', challenge + (token ? ', error="invalid_token"' : ''));
        throw new HttpError(401, 'MCP OAuth authentication required.');
      }
      if (!granted) {
        response.setHeader('WWW-Authenticate', challenge + ', error="insufficient_scope"');
        throw new HttpError(403, 'Missing mail.read scope.');
      }
      let raw: unknown;
      try {
        raw = await body(request);
      } catch (error) {
        if (!(error instanceof HttpError) || error.status !== 400) throw error;
        json(response, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON.' } });
        return;
      }
      const result = await mcp.request(raw, request.headers, config.subject);
      if (result.body) json(response, result.status, result.body);
      else response.writeHead(result.status).end();
      return;
    }
    const callback = /^\/oauth\/(gmail|outlook)\/callback$/.exec(url.pathname);
    if (method === 'GET' && callback) {
      const provider = callback[1] === 'gmail' ? 'gmail' : 'outlook';
      const state = url.searchParams.get('state');
      const code = url.searchParams.get('code');
      let success = false;
      if (state && /^[A-Za-z0-9_-]{43}$/.test(state)) {
        const stateHash = createHash('sha256').update(state).digest('hex');
        const pending = store.claimAuthorization(provider, stateHash, Date.now());
        if (pending) {
          try {
            const settings = config.oauth[provider];
            if (settings && code && code.length <= 4096 && !url.searchParams.has('error')) {
              const refreshToken = await redeemAuthorization(pending.mailbox, settings, code, pending.verifier);
              success = store.completeAuthorization(stateHash, { ...pending.mailbox, kind: 'oauth', refreshToken }, Date.now());
            }
          } catch {
            success = false;
          } finally {
            store.clearAuthorization(stateHash);
          }
        }
      }
      response.writeHead(success ? 200 : 400, {
        'Content-Type': 'text/plain; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
      });
      response.end(success ? '邮箱已授权给 MailManager Dot。请关闭此页后返回 MailManager。'
        : '授权未完成。请返回 MailManager，重新发起授权。');
      return;
    }
    throw new HttpError(404, 'Route not found.');
  }

  async function manage(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
    const method = request.method;
    if (method === 'GET' && path === '/manage/state') {
      const state: DotServiceState = {
        shared: store.mailboxes(), pending: store.pendingIds(),
        oauth: { gmail: !!config.oauth.gmail, outlook: !!config.oauth.outlook },
      };
      json(response, 200, state);
      return;
    }
    const routeMatch = /^\/manage\/(accounts|authorize)\/([^/]+)$/.exec(path);
    if (!routeMatch) throw new HttpError(404, 'Route not found.');
    const id = accountId(routeMatch[2]);
    if (routeMatch[1] === 'accounts' && method === 'PUT') {
      const grant = imapGrant(id, await body(request));
      store.putGrant(grant);
      response.writeHead(204).end();
      return;
    }
    if (routeMatch[1] === 'accounts' && method === 'DELETE') {
      store.revoke(id);
      response.writeHead(204).end();
      return;
    }
    if (routeMatch[1] === 'authorize' && method === 'POST') {
      const mailbox = oauthMailbox(id, await body(request));
      const settings = config.oauth[mailbox.provider];
      if (!settings) throw new HttpError(409, 'Read-only OAuth is not configured for this provider.');
      const state = randomBytes(32).toString('base64url');
      const verifier = randomBytes(32).toString('base64url');
      const codeChallenge = createHash('sha256').update(verifier).digest('base64url');
      const url = authorizationUrl(mailbox, settings, state, codeChallenge);
      store.startAuthorization(mailbox, createHash('sha256').update(state).digest('hex'), verifier, Date.now() + 10 * 60_000);
      json(response, 200, { url });
      return;
    }
    throw new HttpError(405, 'Method not allowed.');
  }

  return { server, events, store };
}

async function run(): Promise<void> {
  const config = dotConfig();
  const { server, events, store } = await createDotServer(config);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.bind, () => {
      server.removeListener('error', reject);
      resolve();
    });
  }).catch((error: unknown) => {
    store.close();
    throw error;
  });
  const scan = () => events.tick().catch(() => console.error('MailManager Dot scheduled check failed.'));
  let running = scan();
  const check = () => { running = scan(); };
  const timer = setInterval(check, 15_000);
  const shutdown = () => {
    clearInterval(timer);
    server.close(() => {
      void running.then(() => store.close());
    });
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log('MailManager Dot is ready.');
}

if (require.main === module) {
  void run().catch(() => {
    console.error('MailManager Dot could not start. Check its configuration, TLS files, database, and listen address.');
    process.exitCode = 1;
  });
}
