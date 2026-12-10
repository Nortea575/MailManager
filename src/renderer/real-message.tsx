import { DownloadSimpleIcon, FileTextIcon, MinusIcon, PaperclipIcon, PlusIcon } from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
body{display:flow-root!important;box-sizing:border-box!important;margin:0!important;padding:16px 18px;color:#30352f;background:#fff;font:14px/1.8 system-ui,sans-serif;overflow-wrap:anywhere}
img{max-width:100%!important;height:auto!important;object-fit:contain}
a{color:#465600}
pre{white-space:pre-wrap}
</style></head><body>`;

const zoomSteps = [0.25, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2];

function FormattedMessage({ html, text, onOpenLink, onEscape, toggleFormat }: {
  html: string;
  text: string;
  onOpenLink: (href: string) => void;
  onEscape: () => void;
  toggleFormat: () => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [frameDocument, setFrameDocument] = useState<Document | null>();
  const [zoom, setZoom] = useState<number>();
  const [scale, setScale] = useState(1);

  useLayoutEffect(() => {
    if (!frameDocument) return;
    const viewport = viewportRef.current!;
    const canvas = canvasRef.current!;
    const frame = frameRef.current!;
    const { body, documentElement } = frameDocument;
    const fitRules = frameDocument.createElement('style');
    if (zoom === undefined) {
      fitRules.textContent = 'html:root body :is(table,div,center){min-width:0!important;max-width:100%!important}'
        + 'html:root body :is(td,th){min-width:0!important;max-width:100%!important}';
      frameDocument.head.append(fitRules);
    }
    let viewportWidth = 0;
    let displayScale = 1;

    function resizeHeight() {
      const height = Math.ceil(Math.max(body.scrollHeight, body.getBoundingClientRect().bottom));
      frame.style.height = `${height}px`;
      canvas.style.height = `${Math.ceil(height * displayScale)}px`;
    }

    function measure() {
      viewportWidth = viewport.clientWidth;
      if (viewportWidth === 0) return;
      // Let responsive mail lay out at the available width before measuring fixed-width content.
      frame.style.width = `${viewportWidth}px`;
      const contentWidth = Math.max(viewportWidth, documentElement.scrollWidth);
      frame.style.width = `${contentWidth}px`;
      displayScale = zoom ?? Math.min(1, viewportWidth / contentWidth);
      frame.style.transform = `scale(${displayScale})`;
      canvas.style.width = `${Math.floor(contentWidth * displayScale)}px`;
      if (zoom === undefined) viewport.scrollLeft = 0;
      setScale(displayScale);
      resizeHeight();
    }

    measure();
    const viewportObserver = new ResizeObserver(() => {
      if (viewportWidth !== viewport.clientWidth) measure();
    });
    viewportObserver.observe(viewport);
    const bodyObserver = new ResizeObserver(resizeHeight);
    bodyObserver.observe(body, { box: 'border-box' });
    frameDocument.addEventListener('load', measure, true);
    return () => {
      viewportObserver.disconnect();
      bodyObserver.disconnect();
      frameDocument.removeEventListener('load', measure, true);
      fitRules.remove();
    };
  }, [frameDocument, zoom]);

  useEffect(() => {
    if (!frameDocument) return;
    const activateLink = (event: MouseEvent) => {
      const target = event.target as Node;
      const element = target.nodeType === Node.ELEMENT_NODE ? target as Element : target.parentElement;
      const href = element?.closest('a[href]')?.getAttribute('href');
      if (href == null) return;
      event.preventDefault();
      if (!event.isTrusted || event.button > 1) return;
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
      const anchor = name ? frameDocument.getElementById(name)
        ?? Array.from(frameDocument.getElementsByName(name)).find(element => element.tagName === 'A') : frameDocument.body;
      anchor?.scrollIntoView({ block: 'start' });
    };
    frameDocument.addEventListener('click', activateLink, true);
    frameDocument.addEventListener('auxclick', activateLink, true);
    function handleEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        onEscape();
      }
    }
    frameDocument.addEventListener('keydown', handleEscape);
    return () => {
      frameDocument.removeEventListener('click', activateLink, true);
      frameDocument.removeEventListener('auxclick', activateLink, true);
      frameDocument.removeEventListener('keydown', handleEscape);
    };
  }, [frameDocument, onOpenLink, onEscape]);

  const currentScale = zoom ?? scale;
  const percent = Math.round(currentScale * 100);
  const smaller = zoomSteps.filter((step) => step < currentScale).at(-1);
  const larger = zoomSteps.find((step) => step > currentScale);

  if (frameDocument === null) return <>
    <p className="form-error body-display" role="status">无法显示格式化正文。{text && '已切换为纯文本。'}</p>
    {text && <PlainMessage text={text} onOpenLink={onOpenLink} />}
  </>;

  return <>
    <div className="body-display body-toolbar" role="group" aria-label="正文显示">
      <button className="quiet-button" type="button" aria-pressed={zoom === undefined} onClick={() => setZoom(undefined)}>适合宽度</button>
      <div className="zoom-controls">
        <button className="icon-button" type="button" aria-label="缩小正文" title="缩小正文" disabled={smaller === undefined} onClick={() => setZoom(smaller)}>
          <MinusIcon size={15} aria-hidden="true" />
        </button>
        <button className="zoom-value" type="button" aria-label={`${percent}%，恢复原始大小`} onClick={() => setZoom(1)} title="恢复原始大小">{percent}%</button>
        <button className="icon-button" type="button" aria-label="放大正文" title="放大正文" disabled={larger === undefined} onClick={() => setZoom(larger)}>
          <PlusIcon size={15} aria-hidden="true" />
        </button>
      </div>
      {text && <button className="quiet-button text-mode-button" type="button" onClick={toggleFormat}>查看纯文本</button>}
    </div>
    <div className="formatted-message" ref={viewportRef}>
      <div className="formatted-canvas" ref={canvasRef}>
        <iframe ref={frameRef} className="html-message" title="邮件正文" sandbox="allow-same-origin" referrerPolicy="no-referrer"
          srcDoc={emailDocument + html + '</body></html>'} onLoad={({ currentTarget }) => {
            const document = currentTarget.contentDocument;
            setFrameDocument(document?.URL === 'about:srcdoc' && document.body ? document : null);
          }} />
      </div>
    </div>
  </>;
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

function MessageBody({ html, text, readingMode, onEscape }: Pick<MailDetail, 'html' | 'text'> & {
  readingMode: MailReadingMode;
  onEscape: () => void;
}) {
  const [formatted, setFormatted] = useState(readingMode === 'html');
  const [linkError, setLinkError] = useState('');

  const openLink = useCallback(async (href: string) => {
    if (!isWebMailLink(href)) return;
    setLinkError('');
    try {
      await mailRequest(window.mailManager.openMailLink(href));
    } catch (cause) {
      setLinkError(mailError(cause, '无法在默认浏览器中打开链接，请重试。'));
    }
  }, []);

  return <>
    {linkError && <p className="form-error" role="alert" style={{ position: 'sticky', top: 0, zIndex: 1,
      padding: '4px 0', backgroundColor: 'var(--ground)' }}>{linkError}</p>}
    {html && (formatted || !text) ? <FormattedMessage html={html} text={text} onOpenLink={openLink} onEscape={onEscape} toggleFormat={() => setFormatted(false)} />
      : text ? <>
        {html && <div className="body-display"><button type="button" className="quiet-button"
          onClick={() => setFormatted(true)}>查看格式化正文</button></div>}
        <PlainMessage text={text} onOpenLink={openLink} />
      </> : <p className="message-body">此邮件没有正文。</p>}
  </>;
}

export function RealMessage({ detail, headingRef, readingMode, onConnectionIssue, onEscape }: {
  detail: MailDetail;
  headingRef: RefObject<HTMLHeadingElement | null>;
  readingMode: MailReadingMode;
  onConnectionIssue: (accountId: string, cause: unknown) => void;
  onEscape: () => void;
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
      <MessageBody key={readingMode} html={detail.html} text={detail.text} readingMode={readingMode} onEscape={onEscape} />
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
