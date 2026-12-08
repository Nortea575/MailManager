import { ipcMain, shell } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { isWebMailLink } from '../shared/mail-link';
import type { MailResult, MailTheme } from '../shared/mail';
import { MailError } from './adapter';
import { DotClient } from './dot';
import { DotRemote } from './dot-remote';
import type { MailClient } from './mail-client';
import type { AppUpdates } from './updates';
import type { Workspace } from './workspace';
import {
  accountName, addAccountInput, field, folderField, inboxMessageRefs, oauthClientInput, paneWidthsInput, searchMailInput, sendMailInput,
} from './validation';

export function registerIpc(
  workspace: Workspace,
  client: MailClient,
  requireWorkspaceFrame: (event: IpcMainInvokeEvent) => void,
  applyTheme: (theme: MailTheme) => void,
  updates: AppUpdates,
): void {
  ipcMain.handle('workspace:get', (event) => {
    requireWorkspaceFrame(event);
    return workspace.getState();
  });
  const on = <T>(channel: string, action: (...args: unknown[]) => T | Promise<T>) => {
    ipcMain.handle(channel, async (event, ...args: unknown[]): Promise<MailResult<T>> => {
      requireWorkspaceFrame(event);
      try {
        return { ok: true, value: await action(...args) };
      } catch (error) {
        if (error instanceof MailError) return { ok: false, code: error.code, error: error.message };
        return { ok: false, code: 'storage', error: '操作未完成。请检查本地设置后重试。' };
      }
    });
  };
  const account = (id: unknown) => field(id, '账号 ID', 100);
  const message = (id: unknown) => field(id, '邮件 ID', 255);
  const attachment = (id: unknown) => field(id, '附件 ID', 255);
  const optionalFolder = (id: unknown) => id === undefined ? undefined : folderField(id);

  on('mail:add-account', (input) => client.addAccount(addAccountInput(input)));
  on('mail:rename-account', (id, name) => client.renameAccount(account(id), accountName(name)));
  on('mail:set-account-group', (id, value) => {
    const groupName = field(value, '分组名称', 100, true).trim();
    if (/[\r\n\x00]/.test(groupName)) throw new MailError('invalid', '分组名称应为一行文字。');
    return client.setAccountGroup(account(id), groupName);
  });
  on('mail:reauthorize-account', (id, password, smtpPassword) => client.reauthorizeAccount(
    account(id),
    password === undefined ? undefined : field(password, '客户端授权码或密码', 4096, true),
    smtpPassword === undefined ? undefined : field(smtpPassword, 'SMTP 密码', 4096, true),
  ));
  const dot = new DotClient(workspace);
  const remote = new DotRemote(workspace);
  on('dot:get-settings', () => dot.getSettings());
  on('dot:connect', (origin, token) => dot.connect(origin, token));
  on('dot:share', (id) => dot.share(id));
  on('dot:revoke', (id) => dot.revoke(id));
  on('dot:remote-settings', () => remote.getSettings());
  on('dot:choose-identity', () => remote.chooseIdentity());
  on('dot:remote-verify', (target) => remote.verify(target));
  on('dot:remote-operate', (action) => remote.run(action));
  on('mail:remove-account', async (value) => {
    const id = account(value);
    await dot.revokeBeforeRemoving(id);
    return client.removeAccount(id);
  });
  on('mail:oauth-client', (input) => client.setOAuthClient(oauthClientInput(input)));
  on('workspace:set-theme', (theme) => {
    if (theme !== 'light' && theme !== 'dark') throw new MailError('invalid', '请选择白昼或黑夜。');
    workspace.setTheme(theme);
    applyTheme(theme);
    return null;
  });
  on('workspace:set-reading-mode', (mode) => {
    if (mode !== 'html' && mode !== 'text') throw new MailError('invalid', '请选择 HTML 或纯文本阅读模式。');
    workspace.setReadingMode(mode);
    return null;
  });
  on('workspace:set-account-grouping', (mode) => {
    if (mode !== 'provider' && mode !== 'custom') throw new MailError('invalid', '请选择账号分组方式。');
    workspace.setAccountGrouping(mode);
    return null;
  });
  on('workspace:set-close-to-tray', (enabled) => {
    if (typeof enabled !== 'boolean') throw new MailError('invalid', '请选择是否关闭到托盘。');
    workspace.setCloseToTray(enabled);
    return null;
  });
  on('workspace:set-pane-widths', (widths) => {
    workspace.setPaneWidths(paneWidthsInput(widths));
    return null;
  });
  ipcMain.handle('workspace:get-update-state', (event) => {
    requireWorkspaceFrame(event);
    return updates.getState();
  });
  on('workspace:check-updates', () => updates.check());
  on('workspace:download-update', () => updates.download());
  on('workspace:install-update', () => updates.install());
  on('mail:folders', (id) => client.getFolders(account(id)));
  on('mail:list', (id, folderId) => client.getMessages(id === null ? null : account(id), optionalFolder(folderId)));
  on('mail:inbox-unread', () => workspace.getInboxUnread());
  on('mail:sync', (id, folderId) => client.syncAccount(account(id), optionalFolder(folderId)));
  on('mail:storage', () => client.getMailStorage());
  on('mail:read', (id, messageId, folderId) => client.getMessage(account(id), message(messageId), optionalFolder(folderId)));
  on('mail:open-link', async (href) => {
    if (!isWebMailLink(href)) throw new MailError('invalid', '邮件链接地址无效。');
    try {
      await shell.openExternal(href);
    } catch {
      throw new MailError('storage', '无法在默认浏览器中打开链接，请重试。');
    }
    return null;
  });
  on('mail:save-attachment', (id, messageId, attachmentId, folderId) => client.saveAttachment(
    account(id), message(messageId), attachment(attachmentId), optionalFolder(folderId),
  ));
  on('mail:search', (input) => client.searchMail(searchMailInput(input)));
  on('mail:set-read', (id, folderId, messageId, read) => {
    if (typeof read !== 'boolean') throw new MailError('invalid', '请检查邮件的已读状态。');
    return client.setRead(account(id), folderField(folderId), message(messageId), read);
  });
  on('mail:mark-inbox-read', (refs) => client.markInboxRead(inboxMessageRefs(refs)));
  on('mail:archive', (id, folderId, messageId) => client.archiveMail(account(id), folderField(folderId), message(messageId)));
  on('mail:move', (id, folderId, messageId, target) => client.moveMail(
    account(id), folderField(folderId), message(messageId), folderField(target),
  ));
  on('mail:pick-attachments', () => client.pickAttachments());
  on('mail:release-attachment', (attachmentId) => client.releaseAttachment(attachment(attachmentId)));
  on('mail:send', (input) => client.sendMail(sendMailInput(input)));
}
