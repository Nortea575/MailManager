import { DownloadSimpleIcon, FileTextIcon, PaperclipIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { RefObject } from 'react';
import type { MailAttachment, MailDetail, MailTheme } from '../shared/mail';
import { fileSize, mailError, mailRequest } from './mail-ui';

const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const emailDocument = (theme: MailTheme) => `<!doctype html><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
:root{color-scheme:${theme}}
body{margin:0;color:${theme === 'light' ? '#30352f' : '#c3c7cb'};background:${theme === 'light' ? '#fdfdfb' : '#0f1011'};font:14px/1.8 system-ui,sans-serif;overflow-wrap:anywhere}
img,table{max-width:100%}a{color:${theme === 'light' ? '#465600' : '#d9fb06'};pointer-events:none}pre{white-space:pre-wrap}
</style>`;

export function RealMessage({ detail, headingRef, theme, onConnectionIssue }: {
  detail: MailDetail;
  headingRef: RefObject<HTMLHeadingElement | null>;
  theme: MailTheme;
  onConnectionIssue: (accountId: string, cause: unknown) => void;
}) {
  const { message } = detail;
  const sender = message.sender.name || message.sender.address || '未知发件人';
  const [savingAttachment, setSavingAttachment] = useState<string>();
  const [formatted, setFormatted] = useState(!detail.text);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  async function save(attachment: MailAttachment) {
    setNotice('');
    setError('');
    setSavingAttachment(attachment.id);
    try {
      const saved = await mailRequest(window.mailManager.saveAttachment(message.accountId, message.id, attachment.id, message.folderId));
      if (saved) setNotice(`已保存 ${attachment.name}`);
    } catch (cause) {
      onConnectionIssue(message.accountId, cause);
      setError(mailError(cause, '无法保存附件，请重试。'));
    } finally {
      setSavingAttachment(undefined);
    }
  }

  return (
    <article className="message-detail" aria-labelledby="message-title">
      <h2 id="message-title" ref={headingRef} tabIndex={-1}>{message.subject || '（无主题）'}</h2>
      <div className="message-meta">
        <div className="sender-avatar" aria-hidden="true">{sender.slice(0, 1).toUpperCase()}</div>
        <div className="participants">
          <div className="sender-line">
            <strong>{sender}</strong>
            {message.sender.name && <span>{message.sender.address}</span>}
          </div>
          {!!detail.recipients.length && (
            <div className="recipient-line">
              <span>收件人</span>
              <span>{detail.recipients.map(({ name, address }) => name ? `${name} <${address}>` : address).join('，')}</span>
            </div>
          )}
        </div>
        <time dateTime={message.receivedAt}>{date.format(new Date(message.receivedAt))}</time>
      </div>
      {detail.html && detail.text && <button type="button" className="quiet-button body-display"
        onClick={() => setFormatted(!formatted)}>{formatted ? '查看纯文本' : '查看格式化正文'}</button>}
      {detail.html && formatted ? (
        <iframe className="html-message" title="邮件正文" sandbox="" referrerPolicy="no-referrer" srcDoc={emailDocument(theme) + detail.html} />
      ) : detail.text ? <p className="message-body plain-message">{detail.text}</p> : <p className="message-body">此邮件没有正文。</p>}
      {!!detail.attachments.length && (
        <section className="attachment" aria-labelledby="attachment-title">
          <h3 id="attachment-title"><PaperclipIcon size={16} aria-hidden="true" />附件 <span>{detail.attachments.length}</span></h3>
          <ul className="download-list">
            {detail.attachments.map((attachment) => (
              <li key={attachment.id}>
                <button className="download-attachment" type="button" aria-label={`保存附件 ${attachment.name}`}
                  disabled={savingAttachment !== undefined} onClick={() => void save(attachment)}>
                  <FileTextIcon size={23} aria-hidden="true" />
                  <span><strong>{attachment.name}</strong><small>{savingAttachment === attachment.id ? '正在保存…' : attachment.size != null ? fileSize(attachment.size) : attachment.contentType}</small></span>
                  <DownloadSimpleIcon size={18} aria-hidden="true" />
                </button>
              </li>
            ))}
          </ul>
          {notice && <p className="form-hint" role="status">{notice}</p>}
          {error && <p className="form-error" role="alert">{error}</p>}
        </section>
      )}
    </article>
  );
}
