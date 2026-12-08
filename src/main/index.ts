import { app, autoUpdater, BrowserWindow, Menu, nativeTheme, session, Tray } from 'electron';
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
const trayIcon = app.isPackaged
  ? join(__dirname, '../../renderer/tray.ico')
  : join(app.getAppPath(), 'public/tray.ico');

let window: BrowserWindow | null = null;
let quitting = false;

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

function showWindow(): void {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function createWindow(theme: MailTheme, workspace: Workspace): void {
  const workspaceWindow = new BrowserWindow({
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
  window = workspaceWindow;

  workspaceWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  workspaceWindow.webContents.on('will-frame-navigate', (event) => {
    if (event.isMainFrame || event.url !== 'about:srcdoc') event.preventDefault();
  });
  workspaceWindow.webContents.on('will-redirect', (event) => event.preventDefault());

  let tray: Tray | null = null;
  workspaceWindow.on('close', (event) => {
    if (quitting || process.platform !== 'win32' || !workspace.getCloseToTray()) return;
    if (!tray) {
      tray = new Tray(trayIcon);
      tray.setToolTip('MailManager');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开 MailManager', click: showWindow },
        { label: '退出 MailManager', click: () => app.quit() },
      ]));
      tray.on('click', showWindow);
    }
    event.preventDefault();
    workspaceWindow.hide();
  });
  workspaceWindow.on('show', () => {
    tray?.destroy();
    tray = null;
  });
  workspaceWindow.on('session-end', () => { quitting = true; });
  workspaceWindow.on('closed', () => {
    tray?.destroy();
    window = null;
  });
  void workspaceWindow.loadURL(desktopUrl);
}

if (app.requestSingleInstanceLock()) {
  app.on('second-instance', showWindow);
  app.on('before-quit', () => { quitting = true; });
  autoUpdater.on('before-quit-for-update', () => { quitting = true; });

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
    createWindow(theme, workspace);
  });

  app.on('window-all-closed', () => app.quit());
} else {
  app.quit();
}
