import { ArchiveBoxIcon, EnvelopeSimpleIcon, EnvelopeSimpleOpenIcon, FolderSimpleIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { MailFolder, MailSummary } from '../shared/mail';
import { MailDialog, mailError, mailRequest } from './mail-ui';

export type MessageAction = 'read' | 'archive' | 'move';

export function MessageActions({ message, folders, canMoveFrom, canArchive, folderError, retryFolders, disabled, onPendingChange, onResult, onConnectionIssue }: {
  message: MailSummary;
  folders: MailFolder[];
  canMoveFrom: boolean;
  canArchive: boolean;
  folderError?: string;
  retryFolders: () => void;
  disabled: boolean;
  onPendingChange: (change: 1 | -1) => void;
  onResult: (action: MessageAction, message: MailSummary, target?: MailFolder) => void;
  onConnectionIssue: (accountId: string, cause: unknown) => void;
}) {
  const [pending, setPending] = useState<MessageAction | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [moveOpen, setMoveOpen] = useState(false);
  const [targetId, setTargetId] = useState('');
  const destinations = folders.filter((folder) => folder.id !== message.folderId && folder.canMoveTo);
  const target = destinations.find(({ id }) => id === targetId);
  const { accountId, folderId, id, unread } = message;

  async function perform(action: MessageAction) {
    onPendingChange(1);
    setError('');
    setNotice('');
    setPending(action);
    try {
      if (action === 'read') await mailRequest(window.mailManager.setRead(accountId, folderId, id, unread));
      if (action === 'archive') await mailRequest(window.mailManager.archiveMail(accountId, folderId, id));
      if (action === 'move') await mailRequest(window.mailManager.moveMail(accountId, folderId, id, target!.id));
      setNotice(action === 'archive' ? '邮件已归档。' : action === 'move' ? `邮件已移动到 ${target!.name}。`
        : unread ? '邮件已标为已读。' : '邮件已标为未读。');
      setMoveOpen(false);
      onResult(action, message, target);
    } catch (cause) {
      onConnectionIssue(accountId, cause);
      setError(mailError(cause, '邮件操作失败，请重试。'));
    } finally {
      setPending(null);
      onPendingChange(-1);
    }
  }

  return (
    <div className="reading-actions">
      <div className="reading-action-buttons" role="group" aria-label="邮件操作" aria-busy={pending !== null}>
        <button type="button" className="quiet-button" disabled={disabled || pending !== null} onClick={() => void perform('read')}>
          {unread ? <EnvelopeSimpleOpenIcon size={15} aria-hidden="true" /> : <EnvelopeSimpleIcon size={15} aria-hidden="true" />}
          {unread ? '标为已读' : '标为未读'}
        </button>
        <button type="button" className="quiet-button" disabled={disabled || pending !== null || !canArchive}
          onClick={() => void perform('archive')}><ArchiveBoxIcon size={15} aria-hidden="true" />归档</button>
        <button type="button" className="quiet-button" disabled={disabled || pending !== null || !canMoveFrom || !destinations.length}
          onClick={() => {
            setError('');
            setTargetId('');
            setMoveOpen(true);
          }}><FolderSimpleIcon size={15} aria-hidden="true" />移动到文件夹</button>
      </div>
      {folderError && <p className="form-hint">{folderError} <button type="button" className="text-button" onClick={retryFolders}>重试</button></p>}
      {error && !moveOpen && <p className="form-error" role="alert">{error}</p>}
      {notice && <p className="form-hint" role="status">{notice}</p>}
      {moveOpen && (
        <MailDialog title="移动到文件夹" busy={pending !== null} onClose={() => setMoveOpen(false)}>
          <form className="dialog-form" onSubmit={(event) => {
            event.preventDefault();
            if (target) void perform('move');
          }}>
            <div className="dialog-body">
              <fieldset className="dialog-fields" disabled={pending !== null}>
                <p className="form-hint">{message.subject || '（无主题）'}</p>
                <label>目标文件夹
                  <select value={targetId} onChange={(event) => setTargetId(event.currentTarget.value)} required autoFocus>
                    <option value="">选择文件夹</option>
                    {destinations.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}
                  </select>
                </label>
                {error && <p className="form-error" role="alert">{error}</p>}
              </fieldset>
            </div>
            <footer className="dialog-footer">
              <button type="button" className="quiet-button" disabled={pending !== null} onClick={() => setMoveOpen(false)}>取消</button>
              <button type="submit" className="primary-button" disabled={pending !== null || !target}>
                {pending ? '正在移动…' : '确认移动'}
              </button>
            </footer>
          </form>
        </MailDialog>
      )}
    </div>
  );
}
