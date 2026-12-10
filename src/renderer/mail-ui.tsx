import { EnvelopeSimpleIcon, XIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { MailAccount, MailErrorCode, MailResult, ProviderId } from '../shared/mail';
import gmailLogo from './assets/providers/gmail.png';
import neteaseLogo from './assets/providers/netease.png';
import outlookLogo from './assets/providers/outlook.png';
import qqLogo from './assets/providers/qq.png';
import xjtuLogo from './assets/providers/xjtu.png';

export const providers = {
  qq: { name: 'QQ 邮箱', auth: '授权码', help: '在 QQ 邮箱网页的设置中开启 IMAP/SMTP 服务，然后输入生成的客户端授权码。' },
  netease: { name: '网易 163 邮箱', auth: '授权码', help: '在网易 163 邮箱的设置中开启 IMAP/SMTP 服务，然后输入生成的客户端授权码。' },
  xjtu: { name: '西交学生邮箱', auth: '客户端专用密码', help: '在西安交通大学学生邮箱中生成客户端专用密码。这里需要邮箱生成的密码，请勿输入校园账号密码。' },
  outlook: { name: 'Outlook', auth: '浏览器授权', help: '在 Microsoft 的授权页面登录并授予 MailManager 访问邮箱的权限。' },
  gmail: { name: 'Gmail', auth: '浏览器授权', help: '在 Google 的授权页面登录，允许 MailManager 读取、发送及管理邮件。旧授权的 Gmail 账号需重新授权才能管理邮件。' },
  custom: { name: '其他邮箱', auth: '授权码或密码', help: '按邮箱服务商提供的配置填写 IMAP 和 SMTP。' },
};

const providerLogos = { gmail: gmailLogo, netease: neteaseLogo, outlook: outlookLogo, qq: qqLogo, xjtu: xjtuLogo };

export const accountStatuses = {
  ready: '已连接',
  offline: '连接失败',
  reauthorize: '需要重新授权',
};

class MailRequestError extends Error {
  constructor(readonly code: MailErrorCode, message: string) {
    super(message);
  }
}

export async function mailRequest<T>(request: Promise<MailResult<T>>) {
  const result = await request;
  if (!result.ok) throw new MailRequestError(result.code, result.error);
  return result.value;
}

export function mailError(error: unknown, fallback: string) {
  return error instanceof MailRequestError ? error.message : fallback;
}

export function mailConnectionIssue(error: unknown): Pick<MailAccount, 'status' | 'syncError'> | undefined {
  if (!(error instanceof MailRequestError)) return;
  if (error.code === 'auth') return { status: 'reauthorize', syncError: error.message };
  if (error.code === 'network') return { status: 'offline', syncError: error.message };
}

const dateTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function AccountStatus({ account }: { account: MailAccount }) {
  return (
    <div className="account-status">
      <span className="connection-status" data-status={account.status}>{accountStatuses[account.status]}</span>
      <span>{account.lastSyncAt
        ? <>上次同步 <time dateTime={account.lastSyncAt}>{dateTime.format(new Date(account.lastSyncAt))}</time></>
        : '尚未同步'}</span>
      {account.syncError && <p>{account.syncError}</p>}
    </div>
  );
}

export function ProviderMark({ provider, inline = false }: { provider: ProviderId; inline?: boolean }) {
  const logo = provider === 'custom'
    ? <EnvelopeSimpleIcon className="provider-logo" aria-hidden="true" />
    : <img className="provider-logo" data-provider={provider} src={providerLogos[provider]} alt="" draggable={false} />;
  return inline ? logo : <span className="account-mark" aria-hidden="true">{logo}</span>;
}

export function MailDialog({ title, children, busy, onClose }: {
  title: string;
  children: ReactNode;
  busy?: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const previousTitle = useRef(title);

  useEffect(() => {
    const dialog = ref.current!;
    const opener = document.activeElement;
    dialog.showModal();
    return () => {
      dialog.close();
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  useEffect(() => {
    if (previousTitle.current === title) return;
    previousTitle.current = title;
    const dialog = ref.current!;
    if (!dialog.contains(document.activeElement)) {
      dialog.querySelector<HTMLElement>('.dialog-header h2')!.focus({ preventScroll: true });
    }
    if (document.documentElement.dataset.performanceMode === 'true' ||
      window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const animation = dialog.querySelector('.dialog-body')?.animate(
      [{ opacity: .72, translate: '0 3px' }, { opacity: 1, translate: '0 0' }],
      { duration: 200, easing: 'cubic-bezier(.22, 1, .36, 1)' },
    );
    return () => animation?.cancel();
  }, [title]);

  return (
    <dialog
      ref={ref}
      className="mail-dialog"
      aria-labelledby="mail-dialog-title"
      aria-busy={busy || undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <header className="dialog-header">
        <h2 id="mail-dialog-title" tabIndex={-1}>{title}</h2>
        <button className="icon-button dialog-close" type="button" aria-label="关闭窗口" disabled={busy} onClick={onClose}>
          <XIcon size={19} aria-hidden="true" />
        </button>
      </header>
      {children}
    </dialog>
  );
}

export function fileSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 ** 2) return `${(size / 1024).toFixed(1)} KB`;
  if (size >= 1024 ** 3) return `${(size / 1024 ** 3).toFixed(1)} GB`;
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
}
