import { DownloadSimpleIcon, FileTextIcon, PaperclipIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import { isMailAnchor, isWebMailLink } from '../shared/mail-link';
import type { MailAttachment, MailDetail, MailReadingMode } from '../shared/mail';
import { fileSize, mailError, mailRequest } from './mail-ui';

const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

const emailDocument = `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
<style>
html,body{height:auto!important;min-height:0!important}
:root{color-scheme:light;overflow:hidden!important}
body{display:flow-root!important;margin:0;padding:12px 14px;color:#30352f;background:#fff;font:14px/1.8 system-ui,sans-serif;overflow-wrap:anywhere}
img,table{max-width:100%!important}
img{object-fit:contain}
a{color:#465600}
pre{white-space:pre-wrap}
</style></head><body>`;

function FormattedMessage({ html, onOpenLink }: { html: string; onOpenLink: (href: string) => void }) {
  const detach = useRef<() => void>(undefined);

  useEffect(() => () => detach.current?.(), []);

  return <iframe className="html-message" title="邮件正文" sandbox="allow-same-origin" referrerPolicy="no-referrer"
    srcDoc={emailDocument + html + '</body></html>'} onLoad={({ currentTarget: frame }) => {
      detach.current?.();
      const document = frame.contentDocument;
      if (!document?.body) return;
      const { body } = document;
      const observer = new ResizeObserver(() => {
        const marginBottom = Number.parseFloat(getComputedStyle(body).marginBottom);
        frame.style.height = `${Math.ceil(body.getBoundingClientRect().bottom + marginBottom)}px`;
      });
      observer.observe(body, { box: 'border-box' });
      const activateLink = (event: MouseEvent) => {
        const target = event.target as Node;
        const element = target.nodeType === Node.ELEMENT_NODE ? target as Element : target.parentElement;
        const href = element?.closest('a[href]')?.getAttribute('href');
        if (href == null) return;
        event.preventDefault();
        if (!event.isTrusted) return;
        if (!isMailAnchor(href)) {
          onOpenLink(href);
          return;
        }
        let name = href.slice(1);
        try {
          name = decodeURIComponent(name);
        } catch (error) {
          if (!(error instanceof URIError)) throw error;
        }
        const anchor = name ? document.getElementById(name)
          ?? Array.from(document.getElementsByName(name)).find(element => element.tagName === 'A') : body;
        anchor?.scrollIntoView();
      };
      document.addEventListener('click', activateLink, true);
      detach.current = () => {
        observer.disconnect();
        document.removeEventListener('click', activateLink, true);
      };
    }} />;
}

const plainUrl = /\bhttps?:\/\/[^\s\u0000-\u001f\u007f<>"“”‘’。；，、！？（）【】「」『』]+/giu;
const closingPunctuation: Record<string, string> = { '(': ')', '[': ']', '{': '}', "'": "'" };

function PlainMessage({ text, onOpenLink }: { text: string; onOpenLink: (href: string) => void }) {
  const parts: ReactNode[] = [];
  let end = 0;
  for (const { 0: candidate, index } of text.matchAll(plainUrl)) {
    const withoutPunctuation = candidate.replace(/[.,;!:]+$/u, '');
    const closing = closingPunctuation[text[index - 1]];
    const href = closing && withoutPunctuation.endsWith(closing) ? withoutPunctuation.slice(0, -1)
      : /[?#]/u.test(candidate) ? candidate : withoutPunctuation;
    if (!isWebMailLink(href)) continue;
    parts.push(text.slice(end, index), <a key={index} href={href} style={{ color: 'var(--accent)' }}
      onClick={(event) => {
        event.preventDefault();
        if (event.nativeEvent.isTrusted) onOpenLink(href);
      }}>{href}</a>);
    end = index + href.length;
  }
  return <p className="message-body plain-message">{parts}{text.slice(end)}</p>;
}

function MessageBody({ html, text, readingMode }: Pick<MailDetail, 'html' | 'text'> & { readingMode: MailReadingMode }) {
  const [formatted, setFormatted] = useState(readingMode === 'html');
  const [linkError, setLinkError] = useState('');

  async function openLink(href: string) {
    if (!isWebMailLink(href)) return;
    setLinkError('');
    try {
      await mailRequest(window.mailManager.openMailLink(href));
    } catch (cause) {
      setLinkError(mailError(cause, '无法在默认浏览器中打开链接，请重试。'));
    }
  }

  return <>
    {linkError && <p className="form-error" role="alert" style={{ position: 'sticky', top: 0, zIndex: 1,
      padding: '4px 0', backgroundColor: 'var(--ground)' }}>{linkError}</p>}
    {html && text && <button type="button" className="quiet-button body-display"
      onClick={() => setFormatted(!formatted)}>{formatted ? '查看纯文本' : '查看格式化正文'}</button>}
    {html && (formatted || !text) ? <FormattedMessage html={html} onOpenLink={openLink} />
      : text ? <PlainMessage text={text} onOpenLink={openLink} />
      : <p className="message-body">此邮件没有正文。</p>}
  </>;
}

export function RealMessage({ detail, headingRef, readingMode, onConnectionIssue }: {
  detail: MailDetail;
  headingRef: RefObject<HTMLHeadingElement | null>;
  readingMode: MailReadingMode;
  onConnectionIssue: (accountId: string, cause: unknown) => void;
}) {
  const { message } = detail;
  const sender = message.sender.name || message.sender.address || '未知发件人';
  const [savingAttachment, setSavingAttachment] = useState<string>();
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
      <MessageBody key={readingMode} html={detail.html} text={detail.text} readingMode={readingMode} />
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
