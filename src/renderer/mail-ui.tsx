import { XIcon } from '@phosphor-icons/react';
import { useEffect, useRef } from 'react';
import type { ReactNode } from 'react';
import type { MailAccount, MailErrorCode, MailResult, ProviderId } from '../shared/mail';

export const providers = {
  qq: { name: 'QQ 邮箱', mark: 'Q', auth: '授权码', help: '在 QQ 邮箱网页的设置中开启 IMAP/SMTP 服务，然后输入生成的客户端授权码。' },
  netease: { name: '网易 163 邮箱', mark: '163', auth: '授权码', help: '在网易 163 邮箱的设置中开启 IMAP/SMTP 服务，然后输入生成的客户端授权码。' },
  xjtu: { name: '西交学生邮箱', mark: '交', auth: '客户端专用密码', help: '在西安交通大学学生邮箱中生成客户端专用密码。这里需要邮箱生成的密码，请勿输入校园账号密码。' },
  outlook: { name: 'Outlook', mark: 'O', auth: '浏览器授权', help: '在 Microsoft 的授权页面登录并授予 MailManager 访问邮箱的权限。' },
  gmail: { name: 'Gmail', mark: 'G', auth: '浏览器授权', help: '在 Google 的授权页面登录，允许 MailManager 读取、发送及管理邮件。旧授权的 Gmail 账号需重新授权才能管理邮件。' },
  custom: { name: '其他邮箱', mark: '@', auth: '授权码或密码', help: '按邮箱服务商提供的配置填写 IMAP 和 SMTP。' },
};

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

export function ProviderMark({ provider }: { provider: ProviderId }) {
  return (
    <span className={provider === 'netease' ? 'account-mark account-mark-number' : 'account-mark'} aria-hidden="true">
      {providers[provider].mark}
    </span>
  );
}

export function MailDialog({ title, children, busy, onClose }: {
  title: string;
  children: ReactNode;
  busy?: boolean;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);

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
        <h2 id="mail-dialog-title">{title}</h2>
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
  return `${(size / 1024 ** 2).toFixed(1)} MB`;
}
