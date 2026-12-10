import type {
  MailAddress, MailConnection, MailErrorCode, MailFolder, MailSearchFilters, MessageBody, MessageHeader, SearchCoverage,
} from '../shared/mail';

export class MailError extends Error {
  constructor(readonly code: MailErrorCode, message: string) {
    super(message);
    this.name = 'MailError';
  }
}

export type ImapCredential =
  | { kind: 'password'; password: string; smtpPassword?: string }
  | { kind: 'oauth'; accessToken: string };

export type ImapSettings = MailConnection;

export interface OutgoingMail {
  from: MailAddress;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  text: string;
  attachments: { name: string; path: string }[];
  reply?: { messageId?: string; references?: string[]; threadId?: string };
}

export interface AdapterSearchResult extends Omit<SearchCoverage, 'accountId'> {
  messages: MessageHeader[];
}

export interface InboxReadOutcome {
  id: string;
  error?: string;
}

export const inboxSeedLimit = 200;

export type InboxCursor =
  | { kind: 'imap'; uidValidity: string; uidNext?: number; lastUid?: number; exists: number; modSeq?: string }
  | { kind: 'gmail'; historyId: string };

export interface InboxChanges {
  headers?: MessageHeader[];
  removed?: string[];
  flags?: { id: string; unread: boolean }[];
  retain?: string[];
}

export interface InboxSyncState {
  cursor: InboxCursor | undefined;
  fullySynced: boolean;
  recentIds: () => string[];
  indexedIds: () => Set<string>;
  contains: (id: string) => boolean;
}

export interface InboxSyncResult {
  cursor: InboxCursor;
  replace: boolean;
  fullySynced: boolean;
}

export interface InlineMailImage {
  contentId: string;
  contentType: string;
  size?: number;
  load(maxBytes: number): Promise<Buffer | undefined>;
}

export type FormatMailHtml = (html: string, images: InlineMailImage[]) => Promise<string | undefined>;

export interface MailAdapter {
  test(): Promise<void>;
  listInbox(since: Date, limit: number): Promise<MessageHeader[]>;
  listFolders(): Promise<MailFolder[]>;
  listFolder(folder: MailFolder, since: Date, limit: number): Promise<MessageHeader[]>;
  scanFolder(folder: MailFolder, onBatch: (headers: MessageHeader[]) => void): Promise<void>;
  syncInbox(state: InboxSyncState, onBatch: (changes: InboxChanges) => void): Promise<InboxSyncResult>;
  getStorageQuota?(): Promise<{ usedBytes: number; limitBytes?: number } | null>;
  readMessage(id: string, folderId?: string, formatHtml?: FormatMailHtml): Promise<MessageBody>;
  readAttachment(messageId: string, attachmentId: string, folderId?: string): Promise<{ name: string; content: Buffer }>;
  search(filters: MailSearchFilters, folder: MailFolder | null, limit: number): Promise<AdapterSearchResult>;
  setRead(folderId: string, id: string, read: boolean): Promise<void>;
  markInboxRead(ids: string[], onBatch: (outcomes: InboxReadOutcome[]) => void): Promise<void>;
  archive(folderId: string, id: string): Promise<void>;
  move(folderId: string, id: string, targetFolderId: string): Promise<void>;
  send(message: OutgoingMail): Promise<void>;
}

export interface OAuthClientConfiguration {
  clientId: string;
  clientSecret?: string;
}

export interface OAuthAuthorization {
  email: string;
  identity: string;
  state: string;
  accessToken: string;
}

export interface OAuthAccess {
  accessToken: string;
  state?: string;
}
