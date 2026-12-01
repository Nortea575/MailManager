import { app, BrowserWindow, nativeTheme, session } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { MailTheme } from '../shared/mail';
import { Workspace } from './workspace';
import { MailClient } from './mail-client';
import { registerIpc } from './ipc';
import { AppUpdates } from './updates';

const desktopUrl = app.isPackaged
  ? pathToFileURL(join(__dirname, '../../renderer/index.html')).href
  : 'http://127.0.0.1:5173/';

let window: BrowserWindow | null = null;

function requireWorkspaceFrame(event: IpcMainInvokeEvent): void {
  const sender = event.senderFrame;
  if (!window || sender !== window.webContents.mainFrame || sender.url !== desktopUrl) {
    throw new Error('Untrusted workspace frame.');
  }
}

function titleBar(theme: MailTheme) {
  return theme === 'light'
    ? { color: '#fdfdfb', symbolColor: '#373c33', height: 44 }
    : { color: '#0f1011', symbolColor: '#9ca3af', height: 44 };
}

function applyTheme(theme: MailTheme): void {
  nativeTheme.themeSource = theme;
  const controls = titleBar(theme);
  window?.setBackgroundColor(controls.color);
  window?.setTitleBarOverlay(controls);
}

function createWindow(theme: MailTheme): void {
  window = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 740,
    minHeight: 560,
    backgroundColor: titleBar(theme).color,
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBar(theme),
    webPreferences: {
      preload: join(__dirname, '../preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url !== 'about:srcdoc') event.preventDefault();
  });
  window.webContents.on('will-redirect', (event) => event.preventDefault());
  window.on('closed', () => { window = null; });
  void window.loadURL(desktopUrl);
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  app.whenReady().then(() => {
    session.defaultSession.setPermissionCheckHandler(() => false);
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, respond) => {
      respond(false);
    });

    const workspace = new Workspace(app.getPath('userData'));
    app.once('will-quit', () => workspace.close());
    const theme = workspace.getTheme();
    applyTheme(theme);
    const updates = new AppUpdates((state) => window?.webContents.send('workspace:update-state', state));
    registerIpc(workspace, new MailClient(workspace, () => window!), requireWorkspaceFrame, applyTheme, updates);
    createWindow(theme);
  });

  app.on('window-all-closed', () => app.quit());
} else {
  app.quit();
}
