import { ipcMain } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import type { MailResult, MailTheme } from '../shared/mail';
import { MailError } from './adapter';
import type { MailClient } from './mail-client';
import { checkForUpdates, openUpdateChannel } from './updates';
import type { Workspace } from './workspace';
import { accountName, addAccountInput, field, folderField, oauthClientInput, searchMailInput, sendMailInput } from './validation';

export function registerIpc(
  workspace: Workspace,
  client: MailClient,
  requireWorkspaceFrame: (event: IpcMainInvokeEvent) => void,
  applyTheme: (theme: MailTheme) => void,
): void {
  ipcMain.handle('workspace:get', (event) => {
    requireWorkspaceFrame(event);
    return workspace.getState();
  });
  ipcMain.handle('workspace:set-preview', (event, enabled: unknown) => {
    requireWorkspaceFrame(event);
    if (typeof enabled !== 'boolean') throw new TypeError('Expected a boolean preview setting.');
    workspace.setPreviewEnabled(enabled);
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
  on('mail:reauthorize-account', (id, password, smtpPassword) => client.reauthorizeAccount(
    account(id),
    password === undefined ? undefined : field(password, '客户端授权码或密码', 4096, true),
    smtpPassword === undefined ? undefined : field(smtpPassword, 'SMTP 密码', 4096, true),
  ));
  on('mail:remove-account', (id) => client.removeAccount(account(id)));
  on('mail:oauth-client', (input) => client.setOAuthClient(oauthClientInput(input)));
  on('workspace:set-theme', (theme) => {
    if (theme !== 'light' && theme !== 'dark') throw new MailError('invalid', '请选择白昼或黑夜。');
    workspace.setTheme(theme);
    applyTheme(theme);
    return null;
  });
  on('workspace:check-updates', checkForUpdates);
  on('workspace:open-update-channel', openUpdateChannel);
  on('mail:folders', (id) => client.getFolders(account(id)));
  on('mail:list', (id, folderId) => client.getMessages(id === null ? null : account(id), optionalFolder(folderId)));
  on('mail:sync', (id, folderId) => client.syncAccount(account(id), optionalFolder(folderId)));
  on('mail:read', (id, messageId, folderId) => client.getMessage(account(id), message(messageId), optionalFolder(folderId)));
  on('mail:save-attachment', (id, messageId, attachmentId, folderId) => client.saveAttachment(
    account(id), message(messageId), attachment(attachmentId), optionalFolder(folderId),
  ));
  on('mail:search', (input) => client.searchMail(searchMailInput(input)));
  on('mail:set-read', (id, folderId, messageId, read) => {
    if (typeof read !== 'boolean') throw new MailError('invalid', '请检查邮件的已读状态。');
    return client.setRead(account(id), folderField(folderId), message(messageId), read);
  });
  on('mail:archive', (id, folderId, messageId) => client.archiveMail(account(id), folderField(folderId), message(messageId)));
  on('mail:move', (id, folderId, messageId, target) => client.moveMail(
    account(id), folderField(folderId), message(messageId), folderField(target),
  ));
  on('mail:pick-attachments', () => client.pickAttachments());
  on('mail:release-attachment', (attachmentId) => client.releaseAttachment(attachment(attachmentId)));
  on('mail:send', (input) => client.sendMail(sendMailInput(input)));
}
