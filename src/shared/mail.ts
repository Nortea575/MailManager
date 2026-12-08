import type { DotRemoteAction, DotRemoteState, DotRemoteTarget, DotSettingsState } from './dot';

export type ProviderId = 'qq' | 'netease' | 'xjtu' | 'outlook' | 'gmail' | 'custom';
export type OAuthProviderId = 'outlook' | 'gmail';
export type MailErrorCode = 'auth' | 'network' | 'config' | 'invalid' | 'missing' | 'send' | 'storage';
export type MailResult<T> = { ok: true; value: T } | { ok: false; code: MailErrorCode; error: string };

export const attachmentLimit = 20 * 1024 * 1024;

export const inboxFolderId = 'INBOX';
export const searchLimit = 100;

export type MailTheme = 'light' | 'dark';
export type MailReadingMode = 'html' | 'text';
export type AccountGrouping = 'provider' | 'custom';

export interface PaneWidths {
  sidebarWidth: number;
  listWidth: number;
}

export const defaultPaneWidths: PaneWidths = { sidebarWidth: 224, listWidth: 396 };
export const minimumPaneWidths = { sidebarWidth: 176, listWidth: 280, readerWidth: 420 };

export interface MailFolder {
  id: string;
  name: string;
  kind: 'inbox' | 'sent' | 'archive' | 'all' | 'drafts' | 'junk' | 'trash' | 'custom';
  canMoveFrom: boolean;
  canMoveTo: boolean;
  lastSyncAt?: string | null;
  fullySynced?: boolean;
  syncError?: string;
}

export const inboxFolder: MailFolder = {
  id: inboxFolderId, name: '收件箱', kind: 'inbox', canMoveFrom: true, canMoveTo: true,
};

export interface MailSearchFilters {
  sender?: string;
  subject?: string;
  keyword?: string;
  since?: string;
  before?: string;
  read: 'all' | 'unread' | 'read';
}

export interface MailSearchInput extends MailSearchFilters {
  accountId: string | null;
  folderId: string | null;
}

export interface SearchCoverage {
  accountId: string;
  checkedFolders: string[];
  notCheckedFolders: string[];
  limited: boolean;
  error?: string;
}

export interface MailSearchResult {
  messages: MailSummary[];
  coverage: SearchCoverage[];
}

export interface MailServer {
  host: string;
  port: number;
  security: 'tls' | 'starttls';
}

export interface MailConnection {
  username: string;
  imap: MailServer;
  smtp: MailServer;
  smtpUsername?: string;
}

export interface MailAccount {
  id: string;
  provider: ProviderId;
  name: string;
  groupName?: string;
  email: string;
  status: 'ready' | 'offline' | 'reauthorize';
  lastSyncAt: string | null;
  syncError: string | null;
}

export interface MailStorageAccountStats {
  accountId: string;
  name: string;
  email: string;
  indexedMessages: number;
  localIndexBytes: number;
  mailBytes: number | null;
  mailLimitBytes: number | null;
  source: 'quota' | 'indexed' | 'unknown';
}

export interface MailStorageStats {
  databaseBytes: number;
  accounts: MailStorageAccountStats[];
}

export interface AddAccountInput {
  provider: ProviderId;
  name: string;
  email?: string;
  password?: string;
  connection?: MailConnection;
  smtpPassword?: string;
}

export interface OAuthClientInput {
  provider: OAuthProviderId;
  clientId: string;
  clientSecret?: string;
}

export interface MailAddress {
  name?: string;
  address: string;
}

export interface MessageHeader {
  id: string;
  sender: MailAddress;
  subject: string;
  receivedAt: string;
  unread: boolean;
  hasAttachments: boolean;
  folder: string;
  folderId: string;
  preview?: string;
  size?: number;
}

export interface MailSummary extends MessageHeader {
  accountId: string;
}

export interface InboxMessageRef {
  accountId: string;
  id: string;
}

export interface MarkInboxReadResult {
  updated: InboxMessageRef[];
  failed: (InboxMessageRef & { error: string; code?: MailErrorCode })[];
}

export interface MailAttachment {
  id: string;
  name: string;
  contentType: string;
  size: number | null;
}

export interface MessageBody {
  text: string;
  html?: string;
  attachments: MailAttachment[];
  recipients: MailAddress[];
  replyTo: MailAddress[];
  messageId?: string;
  references?: string[];
  threadId?: string;
}

export interface MailDetail extends MessageBody {
  message: MailSummary;
}

export interface PickedAttachment {
  id: string;
  name: string;
  size: number;
}

export interface SendMailInput {
  accountId: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  attachments: string[];
  replyToMessageId?: string;
  replyToFolderId?: string;
}

export type AppUpdateInfo = {
  currentVersion: string;
  error?: string;
} & (
  | { status: 'idle' | 'checking' | 'current' | 'unpublished' }
  | { status: 'available' | 'downloaded' | 'installing'; latestVersion: string }
  | { status: 'downloading'; latestVersion: string; percent: number | null }
);

export interface WorkspaceState {
  appVersion: string;
  theme: MailTheme;
  readingMode: MailReadingMode;
  accountGrouping: AccountGrouping;
  closeToTray: boolean;
  paneWidths: PaneWidths;
  credentialsAvailable: boolean;
  accounts: MailAccount[];
  oauthConfigured: Record<OAuthProviderId, boolean>;
}

export interface MailBridge {
  getDotSettings(): Promise<MailResult<DotSettingsState>>;
  connectDot(origin: string, token: string): Promise<MailResult<DotSettingsState>>;
  shareDotAccount(id: string): Promise<MailResult<'shared' | 'authorizing'>>;
  revokeDotAccount(id: string): Promise<MailResult<null>>;
  getDotRemote(): Promise<MailResult<DotRemoteState>>;
  chooseDotIdentity(): Promise<MailResult<string | null>>;
  verifyDotRemote(target: DotRemoteTarget): Promise<MailResult<DotRemoteState>>;
  manageDotRemote(action: DotRemoteAction): Promise<MailResult<DotRemoteState>>;
  getWorkspace(): Promise<WorkspaceState>;
  setTheme(theme: MailTheme): Promise<MailResult<null>>;
  setReadingMode(mode: MailReadingMode): Promise<MailResult<null>>;
  setAccountGrouping(mode: AccountGrouping): Promise<MailResult<null>>;
  setCloseToTray(enabled: boolean): Promise<MailResult<null>>;
  setPaneWidths(widths: PaneWidths): Promise<MailResult<null>>;
  getUpdateState(): Promise<AppUpdateInfo>;
  onUpdateState(listener: (state: AppUpdateInfo) => void): () => void;
  checkForUpdates(): Promise<MailResult<null>>;
  downloadUpdate(): Promise<MailResult<null>>;
  installUpdate(): Promise<MailResult<null>>;
  addAccount(input: AddAccountInput): Promise<MailResult<MailAccount>>;
  renameAccount(accountId: string, name: string): Promise<MailResult<MailAccount>>;
  setAccountGroup(accountId: string, groupName: string): Promise<MailResult<MailAccount>>;
  reauthorizeAccount(accountId: string, password?: string, smtpPassword?: string): Promise<MailResult<MailAccount>>;
  removeAccount(accountId: string): Promise<MailResult<null>>;
  setOAuthClient(input: OAuthClientInput): Promise<MailResult<null>>;
  getMessages(accountId: string | null, folderId?: string): Promise<MailResult<MailSummary[]>>;
  getInboxUnread(): Promise<MailResult<Record<string, number | null>>>;
  syncAccount(accountId: string, folderId?: string): Promise<MailResult<MailAccount>>;
  getMailStorage(): Promise<MailResult<MailStorageStats>>;
  getMessage(accountId: string, messageId: string, folderId?: string): Promise<MailResult<MailDetail>>;
  openMailLink(href: string): Promise<MailResult<null>>;
  saveAttachment(accountId: string, messageId: string, attachmentId: string, folderId?: string): Promise<MailResult<boolean>>;
  getFolders(accountId: string): Promise<MailResult<MailFolder[]>>;
  searchMail(input: MailSearchInput): Promise<MailResult<MailSearchResult>>;
  setRead(accountId: string, folderId: string, messageId: string, read: boolean): Promise<MailResult<null>>;
  markInboxRead(refs: InboxMessageRef[]): Promise<MailResult<MarkInboxReadResult>>;
  archiveMail(accountId: string, folderId: string, messageId: string): Promise<MailResult<null>>;
  moveMail(accountId: string, folderId: string, messageId: string, targetFolderId: string): Promise<MailResult<null>>;
  pickAttachments(): Promise<MailResult<PickedAttachment[]>>;
  releaseAttachment(attachmentId: string): Promise<MailResult<null>>;
  sendMail(input: SendMailInput): Promise<MailResult<null>>;
}
