import { mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { SQLInputValue, SQLOutputValue } from 'node:sqlite';
import { defaultPaneWidths, inboxFolder, inboxFolderId } from '../shared/mail';
import type {
  AccountGrouping, InboxMessageRef, MailAccount, MailConnection, MailFolder, MailPage, MailReadingMode,
  MailSearchFilters, MailSummary, MailTheme, MessageHeader,
  MailStorageStats, OAuthProviderId, PaneWidths, ProviderId, WorkspaceState,
} from '../shared/mail';
import { inboxSeedLimit } from './adapter';
import type { InboxChanges, InboxCursor, InboxSyncResult, InboxSyncState } from './adapter';
import type { CredentialStorage } from './platform';

const messagePageSize = 200;

function messageSelection(id: string | null, folderId: string, filters?: MailSearchFilters) {
  const clauses = ['folder_id = ?'];
  const params: SQLInputValue[] = [folderId];
  if (id !== null) {
    clauses.push('account_id = ?');
    params.push(id);
  }
  if (filters?.since) {
    clauses.push('received_at >= ?');
    params.push(filters.since);
  }
  if (filters?.before) {
    clauses.push('received_at < ?');
    params.push(filters.before);
  }
  if (filters?.read === 'read' || filters?.read === 'unread') {
    clauses.push(`json_extract(header, '$.unread') = ?`);
    params.push(Number(filters.read === 'unread'));
  }
  const sender = `COALESCE(NULLIF(json_extract(header, '$.sender.name'), ''), NULLIF(json_extract(header, '$.sender.address'), ''), '未知发件人') || ' ' || COALESCE(json_extract(header, '$.sender.address'), '')`;
  const subject = `COALESCE(NULLIF(json_extract(header, '$.subject'), ''), '（无主题）')`;
  for (const [query, expression] of [
    [filters?.sender, sender], [filters?.subject, subject], [filters?.keyword, `${sender} || ' ' || ${subject}`],
  ]) {
    if (!query?.trim()) continue;
    clauses.push(`mail_matches(${expression}, ?)`);
    params.push(query.trim().toLowerCase());
  }
  return { where: clauses.join(' AND '), params };
}

export interface StoredAccount extends MailAccount {
  connection: MailConnection | null;
  identity: string | null;
}

export function oauthStorageKey(provider: OAuthProviderId): string {
  return 'oauth-client:' + provider;
}

function accountFromRow(row: Record<string, SQLOutputValue>): StoredAccount {
  return {
    id: row.id as string,
    provider: row.provider as ProviderId,
    name: row.name as string,
    groupName: (row.group_name as string | null) ?? undefined,
    email: row.email as string,
    status: row.status as MailAccount['status'],
    lastSyncAt: row.last_sync_at as string | null,
    syncError: row.sync_error as string | null,
    connection: row.connection === null ? null : JSON.parse(row.connection as string) as MailConnection,
    identity: row.identity as string | null,
  };
}

export function publicAccount({ id, provider, name, groupName, email, status, lastSyncAt, syncError }: StoredAccount): MailAccount {
  return { id, provider, name, ...(groupName ? { groupName } : {}), email, status, lastSyncAt, syncError };
}

export class Workspace {
  private readonly database: DatabaseSync;
  private readonly databasePath: string;

  constructor(
    userData: string,
    private readonly appVersion: string,
    private readonly credentials: CredentialStorage,
  ) {
    mkdirSync(userData, { recursive: true });
    this.databasePath = join(userData, 'workspace.sqlite3');
    this.database = new DatabaseSync(this.databasePath);
    this.database.function('mail_matches', { deterministic: true }, (value, query) => {
      const text = (value as string).toLowerCase();
      return Number((query as string).split(/\s+/u).every((term) => text.includes(term)));
    });
    this.database.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS preferences (
        key TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL CHECK (enabled IN (0, 1))
      ) STRICT;

      CREATE TABLE IF NOT EXISTS pane_widths (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        sidebar_width INTEGER NOT NULL,
        list_width INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS credentials (
        account_id TEXT PRIMARY KEY,
        ciphertext BLOB NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        name TEXT NOT NULL,
        group_name TEXT,
        email TEXT NOT NULL COLLATE NOCASE,
        identity TEXT,
        connection TEXT,
        status TEXT NOT NULL,
        last_sync_at TEXT,
        sync_error TEXT
      ) STRICT;

      CREATE UNIQUE INDEX IF NOT EXISTS accounts_provider_email
      ON accounts (provider, email) WHERE provider <> 'custom';

      CREATE UNIQUE INDEX IF NOT EXISTS accounts_provider_identity
      ON accounts (provider, identity) WHERE identity IS NOT NULL;

      CREATE TABLE IF NOT EXISTS mail_folders (
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        id TEXT NOT NULL,
        descriptor TEXT NOT NULL,
        last_sync_at TEXT,
        PRIMARY KEY (account_id, id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS mail_headers (
        account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        folder_id TEXT NOT NULL,
        id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        header TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_id, id)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS mail_headers_by_date ON mail_headers (folder_id, received_at DESC);
      CREATE INDEX IF NOT EXISTS mail_headers_by_account_date
      ON mail_headers (account_id, folder_id, received_at DESC, id DESC);

      CREATE TABLE IF NOT EXISTS inbox_cursors (
        account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
        cursor TEXT NOT NULL
      ) STRICT;

      CREATE TEMP TABLE pending_headers (
        account_id TEXT NOT NULL,
        folder_id TEXT NOT NULL,
        id TEXT NOT NULL,
        received_at TEXT NOT NULL,
        header TEXT NOT NULL,
        PRIMARY KEY (account_id, folder_id, id)
      ) STRICT, WITHOUT ROWID;

      CREATE TEMP TABLE pending_inbox_flags (
        account_id TEXT NOT NULL,
        id TEXT NOT NULL,
        unread INTEGER,
        PRIMARY KEY (account_id, id)
      ) STRICT, WITHOUT ROWID;

      DELETE FROM preferences WHERE key = 'previewEnabled';
    `);
    this.transaction(() => {
      this.database.exec(`
        DELETE FROM credentials WHERE account_id IN ('system:dot-connection', 'system:dot-remote')
          OR account_id GLOB 'system:dot-grant:*';
        DELETE FROM preferences WHERE key IN ('system:dot-connection', 'system:dot-remote')
          OR key GLOB 'system:dot-grant:*';
      `);
    });
    this.database.exec('PRAGMA wal_checkpoint(TRUNCATE)');

    if (!this.database.prepare("SELECT 1 FROM pragma_table_info('accounts') WHERE name = 'group_name'").get()) {
      this.database.exec('ALTER TABLE accounts ADD COLUMN group_name TEXT');
    }

    if (this.database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'inbox'").get()) {
      this.transaction(() => {
        this.database.prepare(`
          INSERT OR IGNORE INTO mail_folders (account_id, id, descriptor, last_sync_at)
          SELECT id, ?, ?, last_sync_at FROM accounts
        `).run(inboxFolderId, JSON.stringify(inboxFolder));
        this.database.prepare(`
          INSERT OR IGNORE INTO mail_headers (account_id, folder_id, id, received_at, header)
          SELECT account_id, ?, id, received_at, json_set(header, '$.folderId', ?, '$.folder', ?) FROM inbox
        `).run(inboxFolderId, inboxFolderId, inboxFolder.name);
        this.database.exec('DROP TABLE inbox');
      });
    }
  }

  async getState(): Promise<WorkspaceState> {
    const credentialsAvailable = await this.credentials.available();
    const configured = this.database.prepare('SELECT 1 FROM credentials WHERE account_id = ?');
    const widths = this.database.prepare('SELECT sidebar_width, list_width FROM pane_widths WHERE id = 1').get();
    return {
      appVersion: this.appVersion,
      theme: this.getTheme(),
      performanceMode: this.getPreference('performanceMode'),
      readingMode: this.getPreference('plainTextReading') ? 'text' : 'html',
      accountGrouping: this.getPreference('customAccountGrouping') ? 'custom' : 'provider',
      closeToTray: this.getCloseToTray(),
      paneWidths: widths ? { sidebarWidth: widths.sidebar_width as number, listWidth: widths.list_width as number } : defaultPaneWidths,
      credentialsAvailable,
      accounts: this.getAccounts().map(publicAccount),
      oauthConfigured: {
        gmail: configured.get(oauthStorageKey('gmail')) !== undefined,
        outlook: configured.get(oauthStorageKey('outlook')) !== undefined,
      },
    };
  }

  getTheme(): MailTheme {
    return this.getPreference('lightTheme') ? 'light' : 'dark';
  }

  setTheme(theme: MailTheme): void {
    this.setPreference('lightTheme', theme === 'light');
  }

  setPerformanceMode(enabled: boolean): void {
    this.setPreference('performanceMode', enabled);
  }

  setReadingMode(mode: MailReadingMode): void {
    this.setPreference('plainTextReading', mode === 'text');
  }

  setAccountGrouping(mode: AccountGrouping): void {
    this.setPreference('customAccountGrouping', mode === 'custom');
  }

  getCloseToTray(): boolean {
    return this.getPreference('closeToTray');
  }

  setCloseToTray(enabled: boolean): void {
    this.setPreference('closeToTray', enabled);
  }

  setPaneWidths({ sidebarWidth, listWidth }: PaneWidths): void {
    this.database.prepare(`
      INSERT INTO pane_widths (id, sidebar_width, list_width) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET sidebar_width = excluded.sidebar_width, list_width = excluded.list_width
    `).run(sidebarWidth, listWidth);
  }

  getAccounts(): StoredAccount[] {
    return this.database.prepare('SELECT * FROM accounts ORDER BY rowid').all().map(accountFromRow);
  }

  getAccount(id: string): StoredAccount | undefined {
    const row = this.database.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
    return row && accountFromRow(row);
  }

  findAccount(provider: ProviderId, email: string, identity: string | null): StoredAccount | undefined {
    const row = this.database.prepare(
      'SELECT * FROM accounts WHERE provider = ? AND (email = ? OR identity = ?)',
    ).get(provider, email, identity);
    return row && accountFromRow(row);
  }

  async insertAccount(account: StoredAccount, credential: string): Promise<void> {
    const ciphertext = await this.encrypt(credential);
    this.transaction(() => {
      this.database.prepare(`
        INSERT INTO accounts (id, provider, name, email, connection, identity, status)
        VALUES (?, ?, ?, ?, ?, ?, 'ready')
      `).run(account.id, account.provider, account.name, account.email,
        account.connection && JSON.stringify(account.connection), account.identity);
      this.writeCredential(account.id, ciphertext);
    });
  }

  renameAccount(id: string, name: string): void {
    this.database.prepare('UPDATE accounts SET name = ? WHERE id = ?').run(name, id);
  }

  setAccountGroup(id: string, groupName: string): void {
    this.database.prepare('UPDATE accounts SET group_name = ? WHERE id = ?').run(groupName || null, id);
  }

  async updateAuthorization(id: string, credential: string): Promise<void> {
    const ciphertext = await this.encrypt(credential);
    this.transaction(() => {
      this.writeCredential(id, ciphertext);
      this.database.prepare("UPDATE accounts SET status = 'ready', sync_error = NULL WHERE id = ?").run(id);
    });
  }

  removeAccount(id: string): void {
    this.transaction(() => {
      this.database.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      this.removeCredential(id);
    });
  }

  recordFailure(id: string, status: 'offline' | 'reauthorize', message: string): void {
    this.database.prepare('UPDATE accounts SET status = ?, sync_error = ? WHERE id = ?').run(status, message, id);
  }

  getFolders(id: string): MailFolder[] {
    const rows = this.database.prepare(
      'SELECT descriptor, last_sync_at FROM mail_folders WHERE account_id = ? ORDER BY rowid',
    ).all(id);
    return rows.length ? rows.map(({ descriptor, last_sync_at }) => ({
      ...JSON.parse(descriptor as string) as MailFolder,
      lastSyncAt: last_sync_at as string | null,
    })) : [inboxFolder];
  }

  rememberFolders(id: string, folders: MailFolder[]): void {
    this.transaction(() => {
      const found = new Set(folders.map((folder) => folder.id));
      const upsert = this.database.prepare(`
        INSERT INTO mail_folders (account_id, id, descriptor) VALUES (?, ?, ?)
        ON CONFLICT (account_id, id) DO UPDATE SET descriptor = json_patch(mail_folders.descriptor, excluded.descriptor)
      `);
      for (const folder of folders) upsert.run(id, folder.id, JSON.stringify(folder));
      const old = this.database.prepare('SELECT id FROM mail_folders WHERE account_id = ?').all(id);
      const clear = this.database.prepare('DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ?');
      const forget = this.database.prepare('DELETE FROM mail_folders WHERE account_id = ? AND id = ?');
      for (const { id: folderId } of old) {
        if (found.has(folderId as string)) continue;
        clear.run(id, folderId as string);
        forget.run(id, folderId as string);
      }
    });
  }

  async refreshFolder(
    id: string,
    folderId: string,
    scan: (onBatch: (headers: MessageHeader[]) => void) => Promise<void>,
  ): Promise<void> {
    const insert = this.database.prepare(`
      INSERT INTO pending_headers (account_id, folder_id, id, received_at, header) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (account_id, folder_id, id) DO UPDATE SET received_at = excluded.received_at, header = excluded.header
    `);
    try {
      await scan((headers) => this.transaction(() => {
        for (const header of headers) {
          insert.run(id, folderId, header.id, header.receivedAt, JSON.stringify(header));
        }
      }));
      this.transaction(() => {
        this.database.prepare('DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ?').run(id, folderId);
        this.database.prepare(`
          INSERT INTO mail_headers (account_id, folder_id, id, received_at, header)
          SELECT account_id, folder_id, id, received_at, header FROM pending_headers
          WHERE account_id = ? AND folder_id = ?
        `).run(id, folderId);
        this.database.prepare(`
          UPDATE mail_folders SET last_sync_at = ?,
            descriptor = json_set(json_remove(descriptor, '$.syncError'), '$.fullySynced', json('true'))
          WHERE account_id = ? AND id = ?
        `).run(new Date().toISOString(), id, folderId);
      });
    } finally {
      this.database.prepare('DELETE FROM pending_headers WHERE account_id = ? AND folder_id = ?').run(id, folderId);
    }
  }

  async refreshInbox(
    id: string,
    sync: (state: InboxSyncState, onBatch: (changes: InboxChanges) => void) => Promise<InboxSyncResult>,
  ): Promise<void> {
    const saved = this.database.prepare('SELECT cursor FROM inbox_cursors WHERE account_id = ?').get(id);
    const folder = this.getFolders(id).find(({ id }) => id === inboxFolderId) ?? inboxFolder;
    const state: InboxSyncState = {
      cursor: saved ? JSON.parse(saved.cursor as string) as InboxCursor : undefined,
      fullySynced: folder.fullySynced === true,
      recentIds: () => this.database.prepare(`
        SELECT id FROM mail_headers WHERE account_id = ? AND folder_id = ?
        ORDER BY received_at DESC, id DESC LIMIT ?
      `).all(id, inboxFolderId, inboxSeedLimit).map(row => row.id as string),
      indexedIds: () => new Set(this.database.prepare(`
        SELECT id FROM mail_headers WHERE account_id = ? AND folder_id = ?
      `).all(id, inboxFolderId).map(row => row.id as string)),
      contains: (messageId) => this.database.prepare(`
        SELECT 1 FROM mail_headers WHERE account_id = ? AND folder_id = ? AND id = ?
      `).get(id, inboxFolderId, messageId) !== undefined,
    };
    const insert = this.database.prepare(`
      INSERT INTO pending_headers (account_id, folder_id, id, received_at, header) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (account_id, folder_id, id) DO UPDATE SET received_at = excluded.received_at, header = excluded.header
    `);
    const removeStagedHeader = this.database.prepare('DELETE FROM pending_headers WHERE account_id = ? AND folder_id = ? AND id = ?');
    const clearFlag = this.database.prepare('DELETE FROM pending_inbox_flags WHERE account_id = ? AND id = ?');
    const stageFlag = this.database.prepare(`
      INSERT INTO pending_inbox_flags (account_id, id, unread) VALUES (?, ?, ?)
      ON CONFLICT (account_id, id) DO UPDATE SET unread = excluded.unread
    `);
    let retained: string | undefined;
    try {
      const result = await sync(state, ({ headers, removed, flags, retain }) => this.transaction(() => {
        if (retain) retained = JSON.stringify(retain);
        for (const messageId of removed ?? []) {
          removeStagedHeader.run(id, inboxFolderId, messageId);
          stageFlag.run(id, messageId, null);
        }
        for (const { id: messageId, unread } of flags ?? []) stageFlag.run(id, messageId, Number(unread));
        for (const header of headers ?? []) {
          insert.run(id, inboxFolderId, header.id, header.receivedAt, JSON.stringify(header));
          clearFlag.run(id, header.id);
        }
      }));
      this.transaction(() => {
        if (result.replace) {
          this.database.prepare('DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ?').run(id, inboxFolderId);
        }
        this.database.prepare(`
          DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ?
            AND id IN (SELECT id FROM pending_inbox_flags WHERE account_id = ? AND unread IS NULL)
        `).run(id, inboxFolderId, id);
        this.database.prepare(`
          INSERT INTO mail_headers (account_id, folder_id, id, received_at, header)
          SELECT account_id, folder_id, id, received_at, header FROM pending_headers
          WHERE account_id = ? AND folder_id = ?
          ON CONFLICT (account_id, folder_id, id) DO UPDATE SET received_at = excluded.received_at, header = excluded.header
        `).run(id, inboxFolderId);
        if (retained !== undefined) {
          this.database.prepare(`
            DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ?
              AND id NOT IN (SELECT value FROM json_each(?))
          `).run(id, inboxFolderId, retained);
        }
        this.database.prepare(`
          UPDATE mail_headers AS h
          SET header = json_set(h.header, '$.unread', json(CASE WHEN f.unread THEN 'true' ELSE 'false' END))
          FROM pending_inbox_flags f
          WHERE h.account_id = ? AND h.folder_id = ? AND f.account_id = h.account_id AND f.id = h.id
            AND json_extract(h.header, '$.unread') <> f.unread
        `).run(id, inboxFolderId);
        const descriptor = { ...folder, fullySynced: result.fullySynced, lastSyncAt: undefined, syncError: undefined };
        this.database.prepare(`
          INSERT INTO mail_folders (account_id, id, descriptor, last_sync_at) VALUES (?, ?, ?, ?)
          ON CONFLICT (account_id, id) DO UPDATE SET descriptor = excluded.descriptor, last_sync_at = excluded.last_sync_at
        `).run(id, inboxFolderId, JSON.stringify(descriptor), new Date().toISOString());
        this.database.prepare(`
          INSERT INTO inbox_cursors (account_id, cursor) VALUES (?, ?)
          ON CONFLICT (account_id) DO UPDATE SET cursor = excluded.cursor
        `).run(id, JSON.stringify(result.cursor));
      });
    } finally {
      this.database.prepare('DELETE FROM pending_headers WHERE account_id = ? AND folder_id = ?').run(id, inboxFolderId);
      this.database.prepare('DELETE FROM pending_inbox_flags WHERE account_id = ?').run(id);
    }
  }

  recordFolderFailure(id: string, folderId: string, error: string): void {
    if (folderId === inboxFolderId) {
      this.database.prepare(`
        INSERT OR IGNORE INTO mail_folders (account_id, id, descriptor) VALUES (?, ?, ?)
      `).run(id, folderId, JSON.stringify(inboxFolder));
    }
    this.database.prepare(`
      UPDATE mail_folders SET descriptor = json_set(descriptor, '$.syncError', ?)
      WHERE account_id = ? AND id = ?
    `).run(error, id, folderId);
  }

  completeSync(id: string): void {
    const failed = this.getFolders(id).filter(({ syncError }) => syncError).map(({ name }) => name);
    const error = failed.length ? '未同步以下文件夹：' + failed.join('、') + '。' : null;
    this.database.prepare("UPDATE accounts SET status = 'ready', last_sync_at = ?, sync_error = ? WHERE id = ?")
      .run(new Date().toISOString(), error, id);
  }

  getMailStorage(): MailStorageStats {
    const rows = this.database.prepare(`
      WITH messages AS (
        SELECT h.account_id,
          SUM(octet_length(h.header) + octet_length(h.account_id) + octet_length(h.folder_id)
            + octet_length(h.id) + octet_length(h.received_at)) AS index_bytes,
          MAX(json_extract(h.header, '$.size')) AS mail_bytes
        FROM mail_headers h JOIN accounts a ON a.id = h.account_id
        GROUP BY h.account_id, CASE WHEN a.provider = 'gmail' THEN '' ELSE h.folder_id END, h.id
      ),
      totals AS (
        SELECT account_id, COUNT(*) AS indexed_messages, SUM(index_bytes) AS index_bytes, SUM(mail_bytes) AS mail_bytes
        FROM messages GROUP BY account_id
      )
      SELECT a.id, a.name, a.email, COALESCE(t.indexed_messages, 0) AS indexed_messages,
        COALESCE(t.index_bytes, 0) AS index_bytes,
        CASE
          WHEN t.mail_bytes IS NOT NULL THEN t.mail_bytes
          WHEN t.indexed_messages IS NULL
            AND EXISTS (SELECT 1 FROM mail_folders WHERE account_id = a.id)
            AND NOT EXISTS (
              SELECT 1 FROM mail_folders WHERE account_id = a.id
              AND (COALESCE(json_extract(descriptor, '$.fullySynced'), 0) = 0
                OR json_extract(descriptor, '$.syncError') IS NOT NULL)
            )
            THEN 0
          ELSE NULL
        END AS mail_bytes
      FROM accounts a LEFT JOIN totals t ON t.account_id = a.id ORDER BY a.rowid
    `).all();
    const databaseBytes = statSync(this.databasePath).size +
      (statSync(this.databasePath + '-wal', { throwIfNoEntry: false })?.size ?? 0);
    return {
      databaseBytes,
      accounts: rows.map((row) => ({
        accountId: row.id as string,
        name: row.name as string,
        email: row.email as string,
        indexedMessages: row.indexed_messages as number,
        localIndexBytes: row.index_bytes as number,
        mailBytes: row.mail_bytes as number | null,
        mailLimitBytes: null,
        source: row.mail_bytes === null ? 'unknown' : 'indexed',
      })),
    };
  }

  getMessages(id: string | null, folderId = inboxFolderId, offset = 0, filters?: MailSearchFilters): MailPage {
    const { where, params } = messageSelection(id, folderId, filters);
    const count = this.database.prepare(`SELECT COUNT(*) AS total FROM mail_headers WHERE ${where}`).get(...params)!;
    const rows = this.database.prepare(`
      SELECT account_id, header FROM mail_headers WHERE ${where}
      ORDER BY received_at DESC, id DESC, account_id LIMIT ? OFFSET ?
    `).all(...params, messagePageSize, offset);
    const messages = rows.map(({ account_id, header }) => ({
      ...JSON.parse(header as string) as MessageHeader,
      accountId: account_id as string,
    }));
    return { messages, total: count.total as number };
  }

  getInboxMessageRefs(id: string | null, filters?: MailSearchFilters): InboxMessageRef[] {
    const { where, params } = messageSelection(id, inboxFolderId, filters);
    return this.database.prepare(`SELECT account_id, id FROM mail_headers WHERE ${where}`).all(...params)
      .map(row => ({ accountId: row.account_id as string, id: row.id as string }));
  }

  getInboxUnread(): Record<string, number | null> {
    const rows = this.database.prepare(`
      SELECT a.id, CASE WHEN f.last_sync_at IS NULL AND COUNT(h.id) = 0 THEN NULL
        ELSE COUNT(*) FILTER (WHERE json_extract(h.header, '$.unread') = 1) END AS unread
      FROM accounts a
      LEFT JOIN mail_folders f ON f.account_id = a.id AND f.id = ?
      LEFT JOIN mail_headers h ON h.account_id = a.id AND h.folder_id = ?
      GROUP BY a.id
    `).all(inboxFolderId, inboxFolderId);
    return Object.fromEntries(rows.map(({ id, unread }) => [id as string, unread as number | null]));
  }

  getMessage(id: string, folderId: string, messageId: string): MailSummary | undefined {
    const row = this.database.prepare(
      'SELECT header FROM mail_headers WHERE account_id = ? AND folder_id = ? AND id = ?',
    ).get(id, folderId, messageId);
    return row && { ...JSON.parse(row.header as string) as MessageHeader, accountId: id };
  }

  setCachedRead(id: string, folderId: string | null, messageIds: ReadonlySet<string>, read: boolean): void {
    const unread = read ? 'false' : 'true';
    const ids = JSON.stringify([...messageIds]);
    if (folderId === null) {
      this.database.prepare(`
        UPDATE mail_headers SET header = json_set(header, '$.unread', json(?))
        WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))
      `).run(unread, id, ids);
    } else {
      this.database.prepare(`
        UPDATE mail_headers SET header = json_set(header, '$.unread', json(?))
        WHERE account_id = ? AND folder_id = ? AND id IN (SELECT value FROM json_each(?))
      `).run(unread, id, folderId, ids);
    }
  }

  removeCachedMessage(id: string, folderId: string, messageId: string): void {
    this.database.prepare('DELETE FROM mail_headers WHERE account_id = ? AND folder_id = ? AND id = ?').run(id, folderId, messageId);
  }

  async setCredential(accountId: string, credential: string): Promise<void> {
    this.writeCredential(accountId, await this.encrypt(credential));
  }

  async getCredential(accountId: string): Promise<string | undefined> {
    const row = this.database.prepare(
      'SELECT ciphertext FROM credentials WHERE account_id = ?',
    ).get(accountId);
    if (!row) return undefined;

    await this.requireEncryption();
    const ciphertext = Buffer.from(row.ciphertext as Uint8Array);
    const { value, migrate } = await this.credentials.decrypt(ciphertext);
    if (migrate) {
      const updatedCiphertext = await this.credentials.encrypt(value);
      this.database.prepare(`
        UPDATE credentials SET ciphertext = ? WHERE account_id = ? AND ciphertext = ?
      `).run(updatedCiphertext, accountId, ciphertext);
    }
    return value;
  }

  removeCredential(accountId: string): void {
    this.database.prepare('DELETE FROM credentials WHERE account_id = ?').run(accountId);
  }

  close(): void {
    this.database.close();
  }

  private getPreference(key: string): boolean {
    return this.database.prepare('SELECT enabled FROM preferences WHERE key = ?').get(key)?.enabled === 1;
  }

  private setPreference(key: string, enabled: boolean): void {
    this.database.prepare(`
      INSERT INTO preferences (key, enabled) VALUES (?, ?)
      ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled
    `).run(key, Number(enabled));
  }

  private transaction(work: () => void): void {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      work();
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  private writeCredential(key: string, ciphertext: Buffer): void {
    this.database.prepare(`
      INSERT INTO credentials (account_id, ciphertext) VALUES (?, ?)
      ON CONFLICT (account_id) DO UPDATE SET ciphertext = excluded.ciphertext
    `).run(key, ciphertext);
  }

  private async encrypt(value: string): Promise<Buffer> {
    await this.requireEncryption();
    return this.credentials.encrypt(value);
  }

  private async requireEncryption(): Promise<void> {
    if (!await this.credentials.available()) {
      throw new Error('Windows credential encryption is unavailable.');
    }
  }
}
