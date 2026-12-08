type MailBridge = import('./shared/mail').MailBridge;
type AppUpdateInfo = import('./shared/mail').AppUpdateInfo;
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const mailManager: MailBridge = {
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  getDotSettings: () => ipcRenderer.invoke('dot:get-settings'),
  connectDot: (origin, token) => ipcRenderer.invoke('dot:connect', origin, token),
  shareDotAccount: (id) => ipcRenderer.invoke('dot:share', id),
  revokeDotAccount: (id) => ipcRenderer.invoke('dot:revoke', id),
  getDotRemote: () => ipcRenderer.invoke('dot:remote-settings'),
  chooseDotIdentity: () => ipcRenderer.invoke('dot:choose-identity'),
  verifyDotRemote: (target) => ipcRenderer.invoke('dot:remote-verify', target),
  manageDotRemote: (action) => ipcRenderer.invoke('dot:remote-operate', action),
  setTheme: (theme) => ipcRenderer.invoke('workspace:set-theme', theme),
  setReadingMode: (mode) => ipcRenderer.invoke('workspace:set-reading-mode', mode),
  setAccountGrouping: (mode) => ipcRenderer.invoke('workspace:set-account-grouping', mode),
  setCloseToTray: (enabled) => ipcRenderer.invoke('workspace:set-close-to-tray', enabled),
  setPaneWidths: (widths) => ipcRenderer.invoke('workspace:set-pane-widths', widths),
  getUpdateState: () => ipcRenderer.invoke('workspace:get-update-state'),
  onUpdateState: (listener) => {
    const receive = (_event: import('electron').IpcRendererEvent, state: AppUpdateInfo) => listener(state);
    ipcRenderer.on('workspace:update-state', receive);
    return () => { ipcRenderer.removeListener('workspace:update-state', receive); };
  },
  checkForUpdates: () => ipcRenderer.invoke('workspace:check-updates'),
  downloadUpdate: () => ipcRenderer.invoke('workspace:download-update'),
  installUpdate: () => ipcRenderer.invoke('workspace:install-update'),
  addAccount: (input) => ipcRenderer.invoke('mail:add-account', input),
  renameAccount: (id, name) => ipcRenderer.invoke('mail:rename-account', id, name),
  setAccountGroup: (id, groupName) => ipcRenderer.invoke('mail:set-account-group', id, groupName),
  reauthorizeAccount: (id, password, smtpPassword) => ipcRenderer.invoke('mail:reauthorize-account', id, password, smtpPassword),
  removeAccount: (id) => ipcRenderer.invoke('mail:remove-account', id),
  setOAuthClient: (input) => ipcRenderer.invoke('mail:oauth-client', input),
  getFolders: (id) => ipcRenderer.invoke('mail:folders', id),
  getMessages: (id, folderId) => ipcRenderer.invoke('mail:list', id, folderId),
  getInboxUnread: () => ipcRenderer.invoke('mail:inbox-unread'),
  syncAccount: (id, folderId) => ipcRenderer.invoke('mail:sync', id, folderId),
  getMailStorage: () => ipcRenderer.invoke('mail:storage'),
  getMessage: (id, messageId, folderId) => ipcRenderer.invoke('mail:read', id, messageId, folderId),
  openMailLink: (href) => ipcRenderer.invoke('mail:open-link', href),
  saveAttachment: (id, messageId, attachmentId, folderId) => ipcRenderer.invoke('mail:save-attachment', id, messageId, attachmentId, folderId),
  searchMail: (input) => ipcRenderer.invoke('mail:search', input),
  setRead: (id, folderId, messageId, read) => ipcRenderer.invoke('mail:set-read', id, folderId, messageId, read),
  markInboxRead: (refs) => ipcRenderer.invoke('mail:mark-inbox-read', refs),
  archiveMail: (id, folderId, messageId) => ipcRenderer.invoke('mail:archive', id, folderId, messageId),
  moveMail: (id, folderId, messageId, target) => ipcRenderer.invoke('mail:move', id, folderId, messageId, target),
  pickAttachments: () => ipcRenderer.invoke('mail:pick-attachments'),
  releaseAttachment: (attachmentId) => ipcRenderer.invoke('mail:release-attachment', attachmentId),
  sendMail: (input) => ipcRenderer.invoke('mail:send', input),
};
contextBridge.exposeInMainWorld('mailManager', mailManager);
