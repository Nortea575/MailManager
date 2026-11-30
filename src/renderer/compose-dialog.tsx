import { PaperclipIcon, PaperPlaneTiltIcon, XIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { attachmentLimit } from '../shared/mail';
import type { MailAccount, MailDetail, PickedAttachment, SendMailInput } from '../shared/mail';
import { fileSize, MailDialog, mailError, mailRequest } from './mail-ui';

export function ComposeDialog({ accounts, selectedAccount, reply, onClose, onSent, onConnectionIssue }: {
  accounts: MailAccount[];
  selectedAccount: string | null;
  reply?: MailDetail;
  onClose: () => void;
  onSent: () => void;
  onConnectionIssue: (accountId: string, cause: unknown) => void;
}) {
  const [accountId, setAccountId] = useState(reply?.message.accountId ?? selectedAccount ?? accounts[0].id);
  const [to, setTo] = useState(reply
    ? (reply.replyTo.length ? reply.replyTo : [reply.message.sender]).map(({ address }) => address).join(', ')
    : '');
  const [cc, setCc] = useState('');
  const [bcc, setBcc] = useState('');
  const [showCopies, setShowCopies] = useState(false);
  const [subject, setSubject] = useState(reply
    ? (/^re:/i.test(reply.message.subject) ? reply.message.subject : `Re: ${reply.message.subject}`)
    : '');
  const [body, setBody] = useState('');
  const [attachments, setAttachments] = useState<PickedAttachment[]>([]);
  const [confirmation, setConfirmation] = useState<SendMailInput | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const source = accounts.find(({ id }) => id === accountId)!;
  const title = confirmation ? '确认发送邮件' : reply ? '回复邮件' : '写邮件';

  function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (attachments.length > 20 || attachments.reduce((total, attachment) => total + attachment.size, 0) > attachmentLimit) {
      setError('一封邮件最多可添加 20 个附件，总大小限 20 MiB。请移除部分附件。');
      return;
    }
    const addresses = (value: string) => value.split(',').map((address) => address.trim()).filter(Boolean);
    setConfirmation({
      accountId, to: addresses(to), cc: addresses(cc), bcc: addresses(bcc),
      subject: subject.trim(), text: body, attachments: attachments.map(({ id }) => id),
      replyToMessageId: reply?.message.id,
      replyToFolderId: reply?.message.folderId,
    });
    setError('');
  }

  async function pick() {
    setBusy(true);
    setError('');
    try {
      const picked = await mailRequest(window.mailManager.pickAttachments());
      setAttachments((current) => [...current, ...picked]);
    } catch (cause) {
      setError(mailError(cause, '无法添加附件，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function release(id: string) {
    setBusy(true);
    setError('');
    try {
      await mailRequest(window.mailManager.releaseAttachment(id));
      setAttachments((current) => current.filter((attachment) => attachment.id !== id));
    } catch (cause) {
      setError(mailError(cause, '无法移除附件，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  async function close() {
    if (!attachments.length) {
      onClose();
      return;
    }
    setBusy(true);
    const released = await Promise.allSettled(attachments.map(({ id }) => mailRequest(window.mailManager.releaseAttachment(id))));
    const remaining = attachments.filter((_, index) => released[index].status === 'rejected');
    setBusy(false);
    if (!remaining.length) {
      onClose();
      return;
    }
    setAttachments(remaining);
    setConfirmation(null);
    setError('无法释放部分附件，请重试。');
  }

  async function send(input: SendMailInput) {
    setBusy(true);
    setError('');
    try {
      await mailRequest(window.mailManager.sendMail(input));
      onSent();
    } catch (cause) {
      onConnectionIssue(input.accountId, cause);
      setError(mailError(cause, '发送失败。请检查邮箱连接后再试。'));
    } finally {
      setBusy(false);
    }
  }

  const errorMessage = error && <p className="form-error" role="alert">{error}</p>;

  return (
    <MailDialog title={title} onClose={() => void close()} busy={busy}>
      {confirmation ? (
        <>
          <div className="dialog-body">
            <dl className="send-summary">
              <div><dt>发件账号</dt><dd>{source.name} &lt;{source.email}&gt;</dd></div>
              <div><dt>收件人</dt><dd>{confirmation.to.join('，')}</dd></div>
              {!!confirmation.cc?.length && <div><dt>抄送</dt><dd>{confirmation.cc.join('，')}</dd></div>}
              {!!confirmation.bcc?.length && <div><dt>密送</dt><dd>{confirmation.bcc.join('，')}</dd></div>}
              <div><dt>主题</dt><dd>{confirmation.subject || '（无主题）'}</dd></div>
              <div><dt>附件</dt><dd>{attachments.length ? attachments.map(({ name }) => name).join('，') : '无'}</dd></div>
            </dl>
            {errorMessage}
          </div>
          <footer className="dialog-footer">
            <button type="button" className="quiet-button" disabled={busy} onClick={() => {
              setConfirmation(null);
              setError('');
            }}>返回编辑</button>
            <button type="button" className="primary-button" disabled={busy} onClick={() => void send(confirmation)}>
              <PaperPlaneTiltIcon size={16} aria-hidden="true" />{busy ? '正在发送…' : '确认发送'}
            </button>
          </footer>
        </>
      ) : (
        <form className="dialog-form" onSubmit={check}>
          <div className="dialog-body">
            <fieldset className="dialog-fields" disabled={busy}>
              <label>发件账号
                <select value={accountId} disabled={!!reply} onChange={(event) => setAccountId(event.currentTarget.value)}>
                  {(reply ? [source] : accounts).map((item) => <option key={item.id} value={item.id}>{item.name} &lt;{item.email}&gt;</option>)}
                </select>
              </label>
              <div className="recipient-field">
                <label>收件人
                  <input type="email" multiple value={to} autoFocus={!reply} spellCheck={false} required
                    onChange={(event) => setTo(event.currentTarget.value)} placeholder="多个地址用逗号分隔" />
                </label>
                <button className="quiet-button" type="button" aria-expanded={showCopies} onClick={() => setShowCopies(!showCopies)}>
                  抄送／密送
                </button>
              </div>
              {showCopies && (
                <div className="field-pair">
                  <label>抄送<input type="email" multiple value={cc} spellCheck={false} onChange={(event) => setCc(event.currentTarget.value)} /></label>
                  <label>密送<input type="email" multiple value={bcc} spellCheck={false} onChange={(event) => setBcc(event.currentTarget.value)} /></label>
                </div>
              )}
              <label>主题<input value={subject} maxLength={512} onChange={(event) => setSubject(event.currentTarget.value)} /></label>
              <label>正文<textarea value={body} autoFocus={!!reply} onChange={(event) => setBody(event.currentTarget.value)} rows={7} /></label>
              {attachments.length > 0 && <ul className="picked-files">
                {attachments.map((attachment) => (
                  <li key={attachment.id}>
                    <span><strong>{attachment.name}</strong><small>{fileSize(attachment.size)}</small></span>
                    <button type="button" className="icon-button" aria-label={`移除附件 ${attachment.name}`} onClick={() => void release(attachment.id)}><XIcon size={15} aria-hidden="true" /></button>
                  </li>
                ))}
              </ul>}
              {errorMessage}
            </fieldset>
          </div>
          <footer className="dialog-footer">
            <button type="button" className="quiet-button compose-add" disabled={busy} onClick={() => void pick()}>
              <PaperclipIcon size={16} aria-hidden="true" />添加附件
            </button>
            <button type="button" className="quiet-button" disabled={busy} onClick={() => void close()}>取消</button>
            <button type="submit" className="primary-button" disabled={busy}>检查发送信息</button>
          </footer>
        </form>
      )}
    </MailDialog>
  );
}
