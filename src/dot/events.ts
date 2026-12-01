import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { inboxFolderId } from '../shared/mail';
import type { SearchCoverage } from '../shared/mail';
import { accountId, fields, InputError, integer, keywords, record, string } from './input';
import type { DotMail } from './mail';
import type { Match, Subscription, WatchRule } from './store';
import { callbackUrl, CallbackError, sameSecret, signedPost, webhookSecret } from './webhook';
import type { WebhookPost } from './webhook';

const minute = 60_000;
const day = 24 * 60 * minute;
export const watchEventName = 'mail.check';
export const watchEvent = {
  name: watchEventName,
  description: 'Check the inbox of each selected shared account on a schedule. Delivers new matching mail references and changes in incomplete coverage. Filters are combined.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: {
      accountIds: { type: 'array', items: { type: 'string' }, description: 'Shared account IDs. Omit to check all shared accounts.' },
      intervalMinutes: { type: 'integer', minimum: 1, maximum: 1440, default: 30 },
      unreadOnly: { type: 'boolean', default: true },
      sender: { type: 'string', maxLength: 320, description: 'Filter by sender address or name.' },
      subject: { type: 'string', maxLength: 320 },
      keyword: { type: 'string', maxLength: 320, description: 'Filter by sender or subject.' },
    },
    additionalProperties: false,
  },
  payloadSchema: {
    type: 'object',
    properties: {
      matches: { type: 'array', items: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, folderId: { type: 'string' }, messageId: { type: 'string' },
          receivedAt: { type: 'string', format: 'date-time' },
        },
        required: ['accountId', 'folderId', 'messageId', 'receivedAt'],
        additionalProperties: false,
      } },
      coverage: { type: 'array', items: {
        type: 'object',
        properties: {
          accountId: { type: 'string' }, checkedFolders: { type: 'array', items: { type: 'string' } },
          notCheckedFolders: { type: 'array', items: { type: 'string' } }, limited: { type: 'boolean' },
          error: { type: 'string' },
        },
        required: ['accountId', 'checkedFolders', 'notCheckedFolders', 'limited'],
        additionalProperties: false,
      } },
      reasons: { type: 'array', items: { type: 'string' } },
    },
    required: ['matches', 'coverage', 'reasons'],
    additionalProperties: false,
  },
};

function parseSubscription(owner: string, params: Record<string, unknown>, subscribe: boolean) {
  fields(params, ['name', 'arguments', 'delivery', 'cursor', 'ttlMs', '_meta']);
  if (params.name !== watchEventName) throw new InputError('Unknown event name.');
  const args = record(params.arguments ?? {});
  fields(args, ['accountIds', 'intervalMinutes', 'unreadOnly', 'sender', 'subject', 'keyword']);
  if (args.accountIds !== undefined && (!Array.isArray(args.accountIds) || !args.accountIds.length || args.accountIds.length > 64)) {
    throw new InputError('Select between 1 and 64 shared accounts.');
  }
  if (args.unreadOnly !== undefined && typeof args.unreadOnly !== 'boolean') throw new InputError('Invalid unread filter.');
  const rule: WatchRule = {
    accountIds: Array.isArray(args.accountIds) ? [...new Set(args.accountIds.map(accountId))].sort() : [],
    intervalMinutes: args.intervalMinutes === undefined ? 30 : integer(args.intervalMinutes, 1, 1440),
    unreadOnly: args.unreadOnly !== false,
    filters: keywords(args),
  };
  const delivery = record(params.delivery);
  fields(delivery, subscribe ? ['mode', 'url', 'secret'] : ['mode', 'url']);
  if (delivery.mode !== 'webhook') throw new InputError('Webhook delivery is required.');
  const url = callbackUrl(string(delivery.url, 2048));
  const id = 'sub_' + createHash('sha256').update(JSON.stringify([owner, url.href, watchEventName, rule])).digest('base64url');
  return { id, url, rule, secret: subscribe ? webhookSecret(delivery.secret) : undefined };
}

export class DotEvents {
  private activeTick: Promise<void> | undefined;
  private readonly changes = new Map<string, Promise<unknown>>();
  private readonly verified = new Map<string, number>();

  constructor(private readonly mail: DotMail, private readonly post: WebhookPost) {}

  async subscribe(owner: string, params: Record<string, unknown>) {
    const { id, url, rule, secret } = parseSubscription(owner, params, true);
    const lifetime = params.ttlMs === undefined || params.ttlMs === null
      ? 7 * day : Math.min(7 * day, integer(params.ttlMs, 1, Number.MAX_SAFE_INTEGER));
    if (params.cursor !== undefined && params.cursor !== null) throw new InputError('This event does not support replay.');
    if (!secret) throw new InputError('Webhook signing secret is required.');
    return this.change(id, async () => {
      this.checkRule(rule);
      const verificationKey = createHash('sha256').update(JSON.stringify([owner, url.href, secret])).digest('hex');
      if ((this.verified.get(verificationKey) ?? 0) <= Date.now()) {
        const challenge = randomBytes(32).toString('base64url');
        const response = await signedPost(this.post, url, id, secret, 'msg_' + randomUUID(),
          { type: 'verification', challenge }, true);
        if (response.status >= 300 && response.status < 400) throw new CallbackError('redirect_disallowed');
        if (response.status < 200 || response.status >= 300) throw new CallbackError('verification_http_error');
        let echoed: unknown;
        try {
          echoed = record(JSON.parse(response.body ?? '')).challenge;
        } catch {
          throw new CallbackError('challenge_failed');
        }
        if (typeof echoed !== 'string' || !sameSecret(challenge, echoed)) throw new CallbackError('challenge_failed');
        this.verified.set(verificationKey, Date.now() + 5 * minute);
      }
      this.checkRule(rule);
      const now = Date.now();
      const expires = now + lifetime;
      this.mail.store.putSubscription(id, rule, url.href, secret, expires, now);
      return { id, refreshBefore: new Date(expires).toISOString(), cursor: null, truncated: false };
    });
  }

  async unsubscribe(owner: string, params: Record<string, unknown>) {
    const { id } = parseSubscription(owner, params, false);
    return this.change(id, () => {
      this.mail.store.removeSubscription(id);
      return {};
    });
  }

  tick(): Promise<void> {
    this.activeTick ??= this.run().finally(() => { this.activeTick = undefined; });
    return this.activeTick;
  }

  private checkRule(rule: WatchRule): void {
    const shared = new Set(this.mail.accounts().map(({ id }) => id));
    if (!shared.size || rule.accountIds.some((id) => !shared.has(id))) {
      throw new InputError('Select only accounts shared with Dot.');
    }
  }

  private async change<T>(id: string, action: () => T | Promise<T>): Promise<T> {
    const work = (this.changes.get(id) ?? Promise.resolve()).then(action);
    const finished = work.then(() => undefined, () => undefined);
    this.changes.set(id, finished);
    try {
      return await work;
    } finally {
      if (this.changes.get(id) === finished) this.changes.delete(id);
    }
  }

  private async run(): Promise<void> {
    const now = Date.now();
    this.mail.store.prune(now);
    for (const [key, expiration] of this.verified) if (expiration <= now) this.verified.delete(key);
    for (const subscription of this.mail.store.dueSubscriptions(now)) await this.scan(subscription);
    for (const delivery of this.mail.store.dueDeliveries(Date.now())) {
      const saved = this.mail.store.subscription(delivery.subscriptionId, Date.now());
      if (!saved) continue;
      const { event, attempts } = delivery;
      const original = event.data.matches;
      event.data.matches = original.filter(({ accountId }) => this.mail.store.hasGrant(accountId));
      const coverageFailed = event.data.coverage.some((entry) => entry.error || entry.limited || entry.notCheckedFolders.length);
      if (!event.data.matches.length && !coverageFailed) {
        this.mail.store.finishDelivery(event.eventId);
        continue;
      }
      let status = 0;
      try {
        const previous = saved.rotatedAt && Date.now() - saved.rotatedAt <= 5 * minute ? saved.previousSecret : undefined;
        status = (await signedPost(this.post, callbackUrl(saved.url), saved.id, saved.secret,
          event.eventId, event, false, previous)).status;
      } catch (error) {
        if (error instanceof CallbackError && ['invalid_url', 'disallowed_address', 'payload_too_large'].includes(error.reason)) {
          status = 400;
        }
      }
      const retry = attempts < 4 && (status === 0 || status === 408 || status === 429 || status >= 500);
      this.mail.store.finishDelivery(event.eventId, retry ? Date.now() + minute * 2 ** attempts : undefined);
    }
  }

  private async scan(subscription: Subscription): Promise<void> {
    const started = Date.now();
    const { rule } = subscription;
    const selected = rule.accountIds.length ? rule.accountIds : this.mail.accounts().map(({ id }) => id);
    const checked: Record<string, number> = Object.create(null);
    const messages: Match[] = [];
    const coverage: SearchCoverage[] = [];
    const before = new Date(started).toISOString();
    await Promise.all(selected.map(async (id) => {
      const previous = Object.hasOwn(subscription.checked, id) ? subscription.checked[id] : undefined;
      const earliest = Math.max(started - 7 * day, previous === undefined
        ? started - rule.intervalMinutes * minute : previous - 2 * minute);
      const result = await this.mail.search([id], {
        ...rule.filters, read: rule.unreadOnly ? 'unread' : 'all', since: new Date(earliest).toISOString(), before,
      }, inboxFolderId, 100);
      const range = result.coverage[0];
      if (previous !== undefined && previous < started - 7 * day) range.limited = true;
      if (range.checkedFolders.length) checked[id] = started;
      else checked[id] = previous ?? started - rule.intervalMinutes * minute;
      coverage.push(range);
      messages.push(...result.messages.map(({ accountId, folderId, id: messageId, receivedAt }) => ({
        accountId, folderId, messageId, receivedAt,
      })));
    }));
    coverage.sort((left, right) => left.accountId.localeCompare(right.accountId));
    messages.sort((left, right) => right.receivedAt.localeCompare(left.receivedAt));
    const incomplete = coverage.filter(({ notCheckedFolders, limited, error }) => notCheckedFolders.length || limited || error);
    const failure = incomplete.length ? createHash('sha256').update(JSON.stringify(incomplete)).digest('hex') : '';
    const reasons = [
      ...(rule.unreadOnly ? ['unread'] : []),
      ...Object.entries(rule.filters).filter(([, value]) => value).map(([key]) => key),
    ];
    this.mail.store.recordCheck(subscription, checked, messages, coverage, reasons, failure, started, Date.now());
  }
}
