import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import type { DotImapGrant, DotMailbox, DotOAuthMailbox } from '../shared/dot';
import type { MailSearchFilters } from '../shared/mail';

export class InputError extends Error {}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InputError('Expected an object.');
  return value as Record<string, unknown>;
}

export function fields(input: Record<string, unknown>, names: readonly string[]): void {
  if (Object.keys(input).some((key) => !names.includes(key))) throw new InputError('Unexpected input field.');
}

export function string(value: unknown, max: number): string {
  if (typeof value !== 'string' || !value.length || value.length > max || /[\x00-\x1f\x7f]/.test(value)) {
    throw new InputError('Expected a nonempty, single-line string.');
  }
  return value;
}

export function accountId(value: unknown): string {
  const id = string(value, 100);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new InputError('Invalid account ID.');
  return id;
}

export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new InputError('Number is outside the permitted range.');
  }
  return value;
}

function mailbox(id: string, input: Record<string, unknown>): DotMailbox {
  const provider = input.provider;
  if (provider !== 'qq' && provider !== 'netease' && provider !== 'xjtu' && provider !== 'custom'
    && provider !== 'gmail' && provider !== 'outlook') throw new InputError('Unsupported email provider.');
  if (accountId(input.id) !== id) throw new InputError('The account ID must match the URL.');
  const email = string(input.email, 320).trim();
  if (!/^[^\s<>@,;:()"\\[\]]+@[\p{L}\p{N}.-]+$/u.test(email)) throw new InputError('Invalid email address.');
  return { id, provider, email, name: string(input.name, 100) };
}

export function imapGrant(id: string, value: unknown): DotImapGrant {
  const input = record(value);
  fields(input, ['id', 'provider', 'email', 'name', 'kind', 'server', 'username', 'password']);
  const account = mailbox(id, input);
  if (input.kind !== 'imap' || account.provider === 'gmail' || account.provider === 'outlook') {
    throw new InputError('This provider requires its read-only OAuth flow.');
  }
  const server = record(input.server);
  fields(server, ['host', 'port', 'security']);
  const hostInput = string(server.host, 255);
  const host = isIP(hostInput) ? hostInput
    : /^[\p{L}\p{N}.-]+$/u.test(hostInput) ? domainToASCII(hostInput) : '';
  const security = server.security;
  if (!host || (security !== 'tls' && security !== 'starttls')) throw new InputError('Invalid encrypted IMAP server.');
  return {
    ...account,
    provider: account.provider,
    kind: 'imap',
    server: { host, port: integer(server.port, 1, 65535), security },
    username: string(input.username, 320),
    password: string(input.password, 4096),
  };
}

export function oauthMailbox(id: string, value: unknown): DotOAuthMailbox {
  const input = record(value);
  fields(input, ['id', 'provider', 'email', 'name']);
  const account = mailbox(id, input);
  const provider = account.provider;
  if (provider !== 'gmail' && provider !== 'outlook') throw new InputError('Unsupported OAuth provider.');
  return { ...account, provider };
}

export function publicMailbox({ id, provider, name, email }: DotMailbox): DotMailbox {
  return { id, provider, name, email };
}

function date(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const input = string(value, 40);
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(input)
    || !Number.isFinite(Date.parse(input))) throw new InputError('Expected an ISO 8601 timestamp with a time zone.');
  return new Date(input).toISOString();
}

export function searchFilters(input: Record<string, unknown>): MailSearchFilters {
  const read = input.read ?? 'all';
  if (read !== 'all' && read !== 'read' && read !== 'unread') throw new InputError('Invalid read filter.');
  const since = date(input.since);
  const before = date(input.before);
  if (since && before && since >= before) throw new InputError('Search start must precede the end.');
  return { ...keywords(input), since, before, read };
}

export function keywords(input: Record<string, unknown>): Pick<MailSearchFilters, 'sender' | 'subject' | 'keyword'> {
  return {
    sender: input.sender === undefined ? undefined : string(input.sender, 320),
    subject: input.subject === undefined ? undefined : string(input.subject, 320),
    keyword: input.keyword === undefined ? undefined : string(input.keyword, 320),
  };
}
