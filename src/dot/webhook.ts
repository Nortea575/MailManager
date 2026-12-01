import { timingSafeEqual } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { isIP } from 'node:net';
import { checkServerIdentity } from 'node:tls';
import ipaddr = require('ipaddr.js');
import { Webhook } from 'standardwebhooks';
import { InputError } from './input';

export class CallbackError extends Error {
  constructor(readonly reason: string) {
    super('Webhook callback verification failed.');
  }
}

export type WebhookPost = (
  url: URL, headers: Record<string, string>, body: string, verification: boolean,
) => Promise<{ status: number; body?: string }>;

export function sameSecret(expected: string, supplied: string): boolean {
  const expectedBytes = Buffer.from(expected);
  const suppliedBytes = Buffer.from(supplied);
  return expectedBytes.length === suppliedBytes.length && timingSafeEqual(expectedBytes, suppliedBytes);
}

export function callbackUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CallbackError('invalid_url');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new CallbackError('invalid_url');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(hostname) && !isPublicAddress(hostname)) throw new CallbackError('disallowed_address');
  return url;
}

export function webhookSecret(value: unknown): string {
  if (typeof value !== 'string' || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length > 94) {
    throw new InputError('Invalid webhook signing secret.');
  }
  const base64 = value.slice('whsec_'.length);
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length < 24 || bytes.length > 64
    || bytes.toString('base64').replace(/=+$/, '') !== base64.replace(/=+$/, '')) {
    throw new InputError('Invalid webhook signing secret.');
  }
  return value;
}

function isPublicAddress(address: string): boolean {
  const ip = ipaddr.process(address);
  // Select global unicast addresses, including neither IPv6 translation prefixes nor ULA.
  return ip.range() === 'unicast' && (ip.kind() === 'ipv4' || /^[23]/.test(ip.toString()));
}

export const defaultWebhookPost: WebhookPost = async (url, headers, body, verification) => {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const signal = AbortSignal.timeout(10_000);
  let timeout: NodeJS.Timeout | undefined;
  const addresses = await Promise.race([
    lookup(hostname, { all: true }),
    new Promise<never>((_resolve, reject) => {
      timeout = setTimeout(() => reject(new CallbackError('timeout')), 5_000);
    }),
  ]).catch((error: unknown) => {
    if (error instanceof CallbackError) throw error;
    throw new CallbackError('dns_failed');
  }).finally(() => clearTimeout(timeout));
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new CallbackError('disallowed_address');
  }
  const address = addresses.find(({ family }) => family === 4) ?? addresses[0];

  return new Promise((resolve, reject) => {
    const outgoing = request({
      protocol: 'https:',
      hostname: address.address,
      port: url.port || 443,
      path: url.pathname + url.search,
      method: 'POST',
      headers: { ...headers, host: url.host, 'content-length': String(Buffer.byteLength(body)) },
      servername: isIP(hostname) ? '' : hostname,
      checkServerIdentity: (_name, certificate) => checkServerIdentity(hostname, certificate),
      agent: false,
      signal,
    }, (response) => {
      const status = response.statusCode ?? 0;
      if (!verification || status < 200 || status >= 300) {
        response.destroy();
        resolve({ status });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        size += chunk.byteLength;
        if (size > 4096) {
          reject(new CallbackError('challenge_failed'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('error', () => reject(new CallbackError(signal.aborted ? 'timeout' : 'connection_failed')));
      response.on('end', () => resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
    });
    outgoing.on('error', () => reject(new CallbackError(signal.aborted ? 'timeout' : 'connection_failed')));
    outgoing.end(body);
  });
};

export function signedPost(
  post: WebhookPost, url: URL, subscriptionId: string, secret: string, eventId: string, payload: object,
  verification: boolean, previousSecret?: string,
) {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > 256 * 1024) throw new CallbackError('payload_too_large');
  const timestamp = new Date();
  const signature = new Webhook(secret).sign(eventId, timestamp, body);
  const previous = previousSecret ? new Webhook(previousSecret).sign(eventId, timestamp, body) : undefined;
  return post(url, {
    'Content-Type': 'application/json',
    'webhook-id': eventId,
    'webhook-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
    'webhook-signature': previous ? signature + ' ' + previous : signature,
    'X-MCP-Subscription-Id': subscriptionId,
  }, body, verification);
}
