type MailBridge = import('./shared/mail').MailBridge;
const { contextBridge, ipcRenderer } = require('electron') as typeof import('electron');

const mailManager: MailBridge = {
  getWorkspace: () => ipcRenderer.invoke('workspace:get'),
  setPreviewEnabled: (enabled) => ipcRenderer.invoke('workspace:set-preview', enabled),
  setTheme: (theme) => ipcRenderer.invoke('workspace:set-theme', theme),
  checkForUpdates: () => ipcRenderer.invoke('workspace:check-updates'),
  openUpdateChannel: () => ipcRenderer.invoke('workspace:open-update-channel'),
  addAccount: (input) => ipcRenderer.invoke('mail:add-account', input),
  renameAccount: (id, name) => ipcRenderer.invoke('mail:rename-account', id, name),
  reauthorizeAccount: (id, password, smtpPassword) => ipcRenderer.invoke('mail:reauthorize-account', id, password, smtpPassword),
  removeAccount: (id) => ipcRenderer.invoke('mail:remove-account', id),
  setOAuthClient: (input) => ipcRenderer.invoke('mail:oauth-client', input),
  getFolders: (id) => ipcRenderer.invoke('mail:folders', id),
  getMessages: (id, folderId) => ipcRenderer.invoke('mail:list', id, folderId),
  syncAccount: (id, folderId) => ipcRenderer.invoke('mail:sync', id, folderId),
  getMessage: (id, messageId, folderId) => ipcRenderer.invoke('mail:read', id, messageId, folderId),
  saveAttachment: (id, messageId, attachmentId, folderId) => ipcRenderer.invoke('mail:save-attachment', id, messageId, attachmentId, folderId),
  searchMail: (input) => ipcRenderer.invoke('mail:search', input),
  setRead: (id, folderId, messageId, read) => ipcRenderer.invoke('mail:set-read', id, folderId, messageId, read),
  archiveMail: (id, folderId, messageId) => ipcRenderer.invoke('mail:archive', id, folderId, messageId),
  moveMail: (id, folderId, messageId, target) => ipcRenderer.invoke('mail:move', id, folderId, messageId, target),
  pickAttachments: () => ipcRenderer.invoke('mail:pick-attachments'),
  releaseAttachment: (attachmentId) => ipcRenderer.invoke('mail:release-attachment', attachmentId),
  sendMail: (input) => ipcRenderer.invoke('mail:send', input),
};
contextBridge.exposeInMainWorld('mailManager', mailManager);
