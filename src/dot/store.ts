import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { DotGrant, DotMailbox, DotOAuthGrant, DotOAuthMailbox } from '../shared/dot';
import type { MailSearchFilters, SearchCoverage } from '../shared/mail';
import { publicMailbox } from './input';

export interface StoredGrant {
  grant: DotGrant;
  revision: string;
}

export interface PendingGrant {
  mailbox: DotOAuthMailbox;
  verifier: string;
}

export interface WatchRule {
  accountIds: string[];
  intervalMinutes: number;
  unreadOnly: boolean;
  filters: Pick<MailSearchFilters, 'sender' | 'subject' | 'keyword'>;
}

export interface Subscription {
  id: string;
  revision: string;
  url: string;
  secret: string;
  previousSecret?: string;
  rotatedAt?: number;
  rule: WatchRule;
  expires: number;
  checked: Record<string, number>;
  failure: string;
}

export interface Match {
  accountId: string;
  folderId: string;
  messageId: string;
  receivedAt: string;
}

export interface CheckEvent {
  eventId: string;
  name: 'mail.check';
  timestamp: string;
  data: { matches: Match[]; coverage: SearchCoverage[]; reasons: string[] };
  cursor: null;
}

const minute = 60_000;
const seenLifetime = 8 * 24 * 60 * minute;
type Row = Record<string, string | number | Uint8Array | null | bigint>;

export class DotStore {
  private readonly database: DatabaseSync;

  constructor(path: string, private readonly key: Buffer) {
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS storage_key (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cipher BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        mailbox TEXT NOT NULL,
        cipher BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS pending (
        id TEXT PRIMARY KEY,
        state TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        expires INTEGER NOT NULL,
        used INTEGER NOT NULL DEFAULT 0,
        cipher BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        revision TEXT NOT NULL,
        expires INTEGER NOT NULL,
        due INTEGER NOT NULL,
        checked TEXT NOT NULL,
        failure TEXT NOT NULL,
        cipher BLOB NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS seen (
        subscription TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        ref TEXT NOT NULL,
        expires INTEGER NOT NULL,
        PRIMARY KEY (subscription, ref)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS deliveries (
        id TEXT PRIMARY KEY,
        subscription TEXT NOT NULL REFERENCES subscriptions(id) ON DELETE CASCADE,
        due INTEGER NOT NULL,
        attempts INTEGER NOT NULL,
        cipher BLOB NOT NULL
      ) STRICT;
    `);
    const label = 'mailmanager-dot-key';
    try {
      const row = this.database.prepare('SELECT cipher FROM storage_key WHERE id = 1').get();
      if (row) this.decrypt<string>(label, row.cipher as Uint8Array);
      else this.database.prepare('INSERT INTO storage_key VALUES (1, ?)').run(this.encrypted(label, label));
    } catch {
      this.database.close();
      throw new Error('Cannot open Dot database with the configured storage key.');
    }
  }

  close(): void {
    this.database.close();
  }

  mailboxes(): DotMailbox[] {
    return this.database.prepare('SELECT mailbox FROM grants ORDER BY id').all()
      .map((row) => JSON.parse(row.mailbox as string) as DotMailbox);
  }

  pendingIds(now = Date.now()): string[] {
    return this.database.prepare('SELECT id FROM pending WHERE expires > ? ORDER BY id').all(now)
      .map(({ id }) => id as string);
  }

  grant(id: string): StoredGrant | undefined {
    const row = this.database.prepare('SELECT revision, cipher FROM grants WHERE id = ?').get(id);
    if (row) {
      const revision = row.revision as string;
      return { revision, grant: this.decrypt<DotGrant>('grant:' + id + ':' + revision, row.cipher as Uint8Array) };
    }
  }

  hasGrant(id: string, revision?: string): boolean {
    const row = this.database.prepare('SELECT revision FROM grants WHERE id = ?').get(id);
    return row !== undefined && (revision === undefined || row.revision === revision);
  }

  putGrant(grant: DotGrant): void {
    this.transaction(() => {
      this.saveGrant(grant);
      this.database.prepare('DELETE FROM pending WHERE id = ?').run(grant.id);
    });
  }

  rotate(grant: DotOAuthGrant, revision: string, refreshToken: string): void {
    const saved = this.grant(grant.id);
    if (saved?.revision !== revision || saved.grant.kind !== 'oauth' || saved.grant.refreshToken !== grant.refreshToken) return;
    const updated = { ...saved.grant, refreshToken };
    this.database.prepare('UPDATE grants SET cipher = ? WHERE id = ? AND revision = ?')
      .run(this.encrypted('grant:' + grant.id + ':' + revision, updated), grant.id, revision);
  }

  revoke(id: string): void {
    this.transaction(() => {
      this.database.prepare('DELETE FROM pending WHERE id = ?').run(id);
      this.database.prepare('DELETE FROM grants WHERE id = ?').run(id);
    });
  }

  startAuthorization(mailbox: DotOAuthMailbox, state: string, verifier: string, expires: number): void {
    this.database.prepare(`
      INSERT INTO pending (id, state, provider, expires, used, cipher) VALUES (?, ?, ?, ?, 0, ?)
      ON CONFLICT(id) DO UPDATE SET state = excluded.state, provider = excluded.provider,
        expires = excluded.expires, used = 0, cipher = excluded.cipher
    `).run(mailbox.id, state, mailbox.provider, expires, this.encrypted('pending:' + state, { mailbox, verifier }));
  }

  claimAuthorization(provider: DotOAuthMailbox['provider'], state: string, now: number): PendingGrant | undefined {
    const row = this.database.prepare(`
      UPDATE pending SET used = 1 WHERE provider = ? AND state = ? AND used = 0 AND expires > ?
      RETURNING cipher
    `).get(provider, state, now);
    if (row) return this.decrypt<PendingGrant>('pending:' + state, row.cipher as Uint8Array);
  }

  completeAuthorization(state: string, grant: DotOAuthGrant, now: number): boolean {
    return this.transaction(() => {
      const { changes } = this.database.prepare('DELETE FROM pending WHERE id = ? AND state = ? AND used = 1 AND expires > ?')
        .run(grant.id, state, now);
      if (!changes) return false;
      this.saveGrant(grant);
      return true;
    });
  }

  clearAuthorization(state: string): void {
    this.database.prepare('DELETE FROM pending WHERE state = ? AND used = 1').run(state);
  }

  subscription(id: string, now: number): Subscription | undefined {
    const row = this.database.prepare('SELECT * FROM subscriptions WHERE id = ? AND expires > ?').get(id, now);
    if (row) return this.subscriptionFromRow(row);
  }

  putSubscription(id: string, rule: WatchRule, url: string, secret: string, expires: number, now: number): void {
    const saved = this.subscription(id, now);
    const rotated = saved && secret !== saved.secret;
    const revision = randomUUID();
    const cipher = this.encrypted('subscription:' + id + ':' + revision, {
      rule, url, secret,
      previousSecret: rotated ? saved.secret : saved?.previousSecret,
      rotatedAt: rotated ? now : saved?.rotatedAt,
    });
    this.transaction(() => {
      this.database.prepare('DELETE FROM subscriptions WHERE id = ? AND expires <= ?').run(id, now);
      this.database.prepare(`
        INSERT INTO subscriptions (id, revision, expires, due, checked, failure, cipher) VALUES (?, ?, ?, ?, '{}', '', ?)
        ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, expires = excluded.expires, cipher = excluded.cipher
      `).run(id, revision, expires, now, cipher);
    });
  }

  removeSubscription(id: string): void {
    this.database.prepare('DELETE FROM subscriptions WHERE id = ?').run(id);
  }

  prune(now: number): void {
    this.database.prepare('DELETE FROM pending WHERE expires <= ?').run(now);
    this.database.prepare('DELETE FROM subscriptions WHERE expires <= ?').run(now);
    this.database.prepare('DELETE FROM seen WHERE expires <= ?').run(now);
  }

  dueSubscriptions(now: number): Subscription[] {
    return this.database.prepare('SELECT * FROM subscriptions WHERE due <= ? AND expires > ? ORDER BY due LIMIT 20')
      .all(now, now).map((row) => this.subscriptionFromRow(row));
  }

  recordCheck(
    subscription: Subscription, checked: Record<string, number>, candidates: Match[], coverage: SearchCoverage[],
    reasons: string[], failure: string, started: number, now: number,
  ): void {
    this.transaction(() => {
      const { changes } = this.database.prepare(`
        UPDATE subscriptions SET checked = ?, failure = ?, due = ?
        WHERE id = ? AND revision = ? AND expires > ?
      `).run(JSON.stringify(checked), failure, now + subscription.rule.intervalMinutes * minute,
        subscription.id, subscription.revision, now);
      if (!changes) return;
      const remember = this.database.prepare('INSERT OR IGNORE INTO seen (subscription, ref, expires) VALUES (?, ?, ?)');
      const matches = candidates.filter((item) => this.hasGrant(item.accountId)
        && remember.run(subscription.id, JSON.stringify([item.accountId, item.folderId, item.messageId]), now + seenLifetime).changes > 0);
      if (!matches.length && (!failure || failure === subscription.failure)) return;
      const enqueue = this.database.prepare('INSERT INTO deliveries VALUES (?, ?, ?, 0, ?)');
      for (let offset = 0; offset < Math.max(1, matches.length); offset += 100) {
        const eventId = 'evt_' + randomUUID();
        const event: CheckEvent = {
          eventId, name: 'mail.check', timestamp: new Date(started).toISOString(), cursor: null,
          data: { matches: matches.slice(offset, offset + 100), coverage, reasons },
        };
        enqueue.run(eventId, subscription.id, now, this.encrypted('delivery:' + eventId, event));
      }
    });
  }

  dueDeliveries(now: number): { subscriptionId: string; attempts: number; event: CheckEvent }[] {
    return this.database.prepare('SELECT * FROM deliveries WHERE due <= ? ORDER BY due LIMIT 40').all(now).map((row) => ({
      subscriptionId: row.subscription as string,
      attempts: row.attempts as number,
      event: this.decrypt<CheckEvent>('delivery:' + row.id, row.cipher as Uint8Array),
    }));
  }

  finishDelivery(eventId: string, retryAt?: number): void {
    if (retryAt === undefined) this.database.prepare('DELETE FROM deliveries WHERE id = ?').run(eventId);
    else this.database.prepare('UPDATE deliveries SET due = ?, attempts = attempts + 1 WHERE id = ?').run(retryAt, eventId);
  }

  private saveGrant(grant: DotGrant): void {
    const revision = randomUUID();
    this.database.prepare(`
      INSERT INTO grants (id, revision, mailbox, cipher) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET revision = excluded.revision, mailbox = excluded.mailbox, cipher = excluded.cipher
    `).run(grant.id, revision, JSON.stringify(publicMailbox(grant)),
      this.encrypted('grant:' + grant.id + ':' + revision, grant));
  }

  private subscriptionFromRow(row: Row): Subscription {
    const id = row.id as string;
    const revision = row.revision as string;
    const settings = this.decrypt<Pick<Subscription, 'rule' | 'url' | 'secret' | 'previousSecret' | 'rotatedAt'>>(
      'subscription:' + id + ':' + revision, row.cipher as Uint8Array);
    return {
      ...settings, id, revision, expires: row.expires as number, failure: row.failure as string,
      checked: JSON.parse(row.checked as string) as Record<string, number>,
    };
  }

  private encrypted(label: string, value: unknown): Buffer {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
    cipher.setAAD(Buffer.from(label));
    const sealed = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]);
  }

  private decrypt<T>(label: string, value: Uint8Array): T {
    const decipher = createDecipheriv('aes-256-gcm', this.key, value.subarray(0, 12));
    decipher.setAAD(Buffer.from(label));
    decipher.setAuthTag(value.subarray(12, 28));
    const decrypted = Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]);
    return JSON.parse(decrypted.toString('utf8')) as T;
  }

  private transaction<T>(action: () => T): T {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}
