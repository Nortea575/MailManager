import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { minimumPaneWidths } from '../shared/mail';
import type {
  AddAccountInput, InboxMessageRef, MailConnection, MailSearchInput, MailServer, OAuthClientInput, PaneWidths, SendMailInput,
} from '../shared/mail';
import { MailError } from './adapter';

export function field(value: unknown, label: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && value.length === 0)) {
    throw new MailError('invalid', '请检查' + label + '。');
  }
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MailError('invalid', '请求内容无效。');
  }
  return value as Record<string, unknown>;
}

export function paneWidthsInput(value: unknown): PaneWidths {
  const { sidebarWidth, listWidth } = record(value);
  if (typeof sidebarWidth !== 'number' || !Number.isSafeInteger(sidebarWidth) || sidebarWidth < minimumPaneWidths.sidebarWidth
    || typeof listWidth !== 'number' || !Number.isSafeInteger(listWidth) || listWidth < minimumPaneWidths.listWidth) {
    throw new MailError('invalid', '栏宽无效。');
  }
  return { sidebarWidth, listWidth };
}

export function emailAddress(value: unknown): string {
  const address = field(value, '邮箱地址', 320).trim();
  if (!/^[^\s<>@,;:()"\\[\]\x00-\x1f\x7f]+@[\p{L}\p{N}.-]+$/u.test(address)) {
    throw new MailError('invalid', '请输入完整的邮箱地址。');
  }
  return address;
}

export function accountName(value: unknown): string {
  const name = field(value, '账号名称', 100, true).trim();
  if (/[\r\n\x00]/.test(name)) throw new MailError('invalid', '账号名称应为一行文字。');
  return name;
}

export function passwordField(value: unknown, label = '客户端授权码或密码'): string {
  return field(value, label, 4096);
}

function server(value: unknown): MailServer {
  const parameters = record(value);
  const input = field(parameters.host, '服务器主机名', 255).trim().replace(/^\[(.*)\]$/, '$1');
  const host = isIP(input) ? input : /^[\p{L}\p{N}._-]+$/u.test(input) ? domainToASCII(input) : '';
  if (!host) throw new MailError('invalid', '请输入服务器主机名或 IP 地址。');
  if (typeof parameters.port !== 'number' || !Number.isInteger(parameters.port) || parameters.port < 1 || parameters.port > 65535) {
    throw new MailError('invalid', '服务器端口应为 1 到 65535 的整数。');
  }
  if (parameters.security !== 'tls' && parameters.security !== 'starttls') {
    throw new MailError('invalid', '请选择 SSL/TLS 或 STARTTLS。');
  }
  return { host, port: parameters.port, security: parameters.security };
}

function connection(value: unknown): MailConnection {
  const input = record(value);
  const username = field(input.username, '收件用户名', 320).trim();
  if (!username || /[\r\n\x00]/.test(username)) throw new MailError('invalid', '请检查收件用户名。');
  const smtpUsername = input.smtpUsername
    ? field(input.smtpUsername, 'SMTP 用户名', 320).trim() : undefined;
  if (smtpUsername && /[\r\n\x00]/.test(smtpUsername)) throw new MailError('invalid', '请检查 SMTP 用户名。');
  return { username, smtpUsername, imap: server(input.imap), smtp: server(input.smtp) };
}

export function addAccountInput(value: unknown): AddAccountInput {
  const input = record(value);
  const name = accountName(input.name);
  const provider = input.provider;
  if (provider === 'gmail' || provider === 'outlook') {
    return { provider, name, email: input.email ? emailAddress(input.email) : undefined };
  }
  if (provider !== 'qq' && provider !== 'netease' && provider !== 'xjtu' && provider !== 'custom') {
    throw new MailError('invalid', '请选择邮箱服务商。');
  }
  return {
    provider,
    name,
    email: emailAddress(input.email),
    password: passwordField(input.password),
    smtpPassword: provider === 'custom' && input.smtpPassword
      ? passwordField(input.smtpPassword, 'SMTP 密码') : undefined,
    connection: provider === 'custom' ? connection(input.connection) : undefined,
  };
}

export function oauthClientInput(value: unknown): OAuthClientInput {
  const input = record(value);
  const clientId = field(input.clientId, 'OAuth 客户端 ID', 255).trim();
  if (input.provider === 'gmail' && /^[a-z0-9.-]+\.apps\.googleusercontent\.com$/i.test(clientId)) {
    return {
      provider: 'gmail',
      clientId,
      clientSecret: input.clientSecret ? field(input.clientSecret, 'Google 客户端凭据', 4096).trim() : undefined,
    };
  }
  if (input.provider === 'outlook' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(clientId)) {
    return { provider: 'outlook', clientId };
  }
  throw new MailError('invalid', '请填写该服务商的桌面应用客户端 ID。');
}

function recipients(value: unknown, required: boolean): string[] {
  if (value === undefined && !required) return [];
  if (!Array.isArray(value) || value.length > 100 || (required && value.length === 0)) {
    throw new MailError('invalid', '请检查收件人列表。');
  }
  return value.map(emailAddress);
}

export function sendMailInput(value: unknown): SendMailInput {
  const input = record(value);
  const subject = field(input.subject, '主题', 512, true);
  if (/[\r\n\x00]/.test(subject)) throw new MailError('invalid', '主题应为一行文字。');
  if (!Array.isArray(input.attachments) || input.attachments.length > 20) {
    throw new MailError('invalid', '一封邮件最多可添加 20 个附件。');
  }
  return {
    accountId: field(input.accountId, '发件账号', 100),
    to: recipients(input.to, true),
    cc: recipients(input.cc, false),
    bcc: recipients(input.bcc, false),
    subject,
    text: field(input.text, '正文', 1_000_000, true),
    attachments: [...new Set(input.attachments.map((id) => field(id, '附件', 100)))],
    replyToMessageId: input.replyToMessageId
      ? field(input.replyToMessageId, '原邮件', 255) : undefined,
    replyToFolderId: input.replyToFolderId === undefined ? undefined : folderField(input.replyToFolderId),
  };
}

export function folderField(value: unknown): string {
  const name = field(value, '邮件文件夹', 1024);
  if (/[\x00-\x1f\x7f]/.test(name)) throw new MailError('invalid', '邮件文件夹无效。');
  return name;
}

export function inboxMessageRefs(value: unknown): InboxMessageRef[] {
  if (!Array.isArray(value)) throw new MailError('invalid', '请检查所选邮件。');
  return Array.from(value, item => {
    const ref = record(item);
    return { accountId: field(ref.accountId, '账号 ID', 100), id: field(ref.id, '邮件 ID', 255) };
  });
}

function searchText(value: unknown): string | undefined {
  if (value === undefined || value === '') return undefined;
  const text = field(value, '搜索词', 200).trim();
  if (/[\x00-\x1f\x7f]/.test(text)) throw new MailError('invalid', '搜索词应为一行文字。');
  return text || undefined;
}

function searchTime(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = field(value, '搜索日期', 40);
  const time = new Date(text);
  if (!Number.isFinite(time.getTime()) || text !== time.toISOString()) {
    throw new MailError('invalid', '请检查搜索的日期范围。');
  }
  return text;
}

export function searchMailInput(value: unknown): MailSearchInput {
  const input = record(value);
  const since = searchTime(input.since);
  const before = searchTime(input.before);
  if (since && before && since >= before) throw new MailError('invalid', '开始日期应早于结束日期。');
  if (input.read !== 'all' && input.read !== 'read' && input.read !== 'unread') {
    throw new MailError('invalid', '请选择邮件的已读筛选状态。');
  }
  const accountId = input.accountId === null ? null : field(input.accountId, '账号 ID', 100);
  const folderId = input.folderId === null ? null : folderField(input.folderId);
  if (folderId !== null && accountId === null) throw new MailError('invalid', '请选择文件夹所属的账号。');
  return {
    accountId, folderId, since, before, read: input.read,
    sender: searchText(input.sender), subject: searchText(input.subject), keyword: searchText(input.keyword),
  };
}
