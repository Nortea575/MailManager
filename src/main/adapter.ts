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

export interface MailAdapter {
  test(): Promise<void>;
  listInbox(since: Date, limit: number): Promise<MessageHeader[]>;
  listFolders(): Promise<MailFolder[]>;
  listFolder(folder: MailFolder, since: Date, limit: number): Promise<MessageHeader[]>;
  readMessage(id: string, folderId?: string): Promise<MessageBody>;
  readAttachment(messageId: string, attachmentId: string, folderId?: string): Promise<{ name: string; content: Buffer }>;
  search(filters: MailSearchFilters, folder: MailFolder | null, limit: number): Promise<AdapterSearchResult>;
  setRead(folderId: string, id: string, read: boolean): Promise<void>;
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
