import type { AppUpdateInfo, MailBridge } from '../shared/mail';

interface WebViewMessage {
  id?: number;
  result?: unknown;
  error?: string;
  event?: string;
  payload?: unknown;
}

interface WebViewHost {
  postMessage(message: object): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WebViewMessage>) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent<WebViewMessage>) => void): void;
}

declare global {
  interface Window { mailManager: MailBridge }
}

const host = (window as Window & { chrome?: { webview?: WebViewHost } }).chrome?.webview;
let nextId = 0;
const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

host?.addEventListener('message', ({ data }) => {
  if (data.id === undefined) return;
  const call = pending.get(data.id);
  if (!call) return;
  pending.delete(data.id);
  if (data.error) call.reject(new Error(data.error));
  else call.resolve(data.result);
});

function invoke<T>(method: string, ...args: unknown[]): Promise<T> {
  if (!host) return Promise.reject(new Error('请在 MailManager 中打开邮件工作台。'));
  const id = ++nextId;
  return new Promise<T>((resolve, reject) => {
    pending.set(id, { resolve: value => resolve(value as T), reject });
    host.postMessage({ id, method, args });
  });
}

function subscribe<T>(name: string, listener: (value: T) => void): () => void {
  const receive = ({ data }: MessageEvent<WebViewMessage>) => {
    if (data.event === name) listener(data.payload as T);
  };
  host?.addEventListener('message', receive);
  return () => host?.removeEventListener('message', receive);
}

window.mailManager ??= {
  getWorkspace: () => invoke('workspace:get'),
  setTheme: theme => invoke('workspace:set-theme', theme),
  setPerformanceMode: enabled => invoke('workspace:set-performance-mode', enabled),
  setReadingMode: mode => invoke('workspace:set-reading-mode', mode),
  setAccountGrouping: mode => invoke('workspace:set-account-grouping', mode),
  setCloseToTray: enabled => invoke('workspace:set-close-to-tray', enabled),
  setPaneWidths: widths => invoke('workspace:set-pane-widths', widths),
  getUpdateState: () => invoke('workspace:get-update-state'),
  onUpdateState: listener => subscribe<AppUpdateInfo>('workspace:update-state', listener),
  checkForUpdates: () => invoke('workspace:check-updates'),
  downloadUpdate: () => invoke('workspace:download-update'),
  installUpdate: () => invoke('workspace:install-update'),
  addAccount: input => invoke('mail:add-account', input),
  renameAccount: (id, name) => invoke('mail:rename-account', id, name),
  setAccountGroup: (id, group) => invoke('mail:set-account-group', id, group),
  reauthorizeAccount: (id, password, smtpPassword) => invoke('mail:reauthorize-account', id, password, smtpPassword),
  removeAccount: id => invoke('mail:remove-account', id),
  setOAuthClient: input => invoke('mail:oauth-client', input),
  getFolders: id => invoke('mail:folders', id),
  getMessages: (id, folderId, offset, filters) => invoke('mail:list', id, folderId, offset, filters),
  getInboxMessageRefs: (id, filters) => invoke('mail:inbox-message-refs', id, filters),
  onInboxSync: listener => subscribe<string>('mail:inbox-sync', listener),
  getInboxUnread: () => invoke('mail:inbox-unread'),
  syncAccount: (id, folderId) => invoke('mail:sync', id, folderId),
  getMailStorage: () => invoke('mail:storage'),
  getMessage: (id, messageId, folderId) => invoke('mail:read', id, messageId, folderId),
  openMailLink: href => invoke('mail:open-link', href),
  saveAttachment: (id, messageId, attachmentId, folderId) => invoke('mail:save-attachment', id, messageId, attachmentId, folderId),
  searchMail: input => invoke('mail:search', input),
  setRead: (id, folderId, messageId, read) => invoke('mail:set-read', id, folderId, messageId, read),
  markInboxRead: refs => invoke('mail:mark-inbox-read', refs),
  archiveMail: (id, folderId, messageId) => invoke('mail:archive', id, folderId, messageId),
  moveMail: (id, folderId, messageId, target) => invoke('mail:move', id, folderId, messageId, target),
  pickAttachments: () => invoke('mail:pick-attachments'),
  releaseAttachment: attachmentId => invoke('mail:release-attachment', attachmentId),
  sendMail: input => invoke('mail:send', input),
};
