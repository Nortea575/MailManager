import { ArrowLeftIcon, ArrowSquareOutIcon, CaretRightIcon, PlusIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { FormEvent } from 'react';
import type { AddAccountInput, MailAccount, MailServer, OAuthProviderId, ProviderId, WorkspaceState } from '../shared/mail';
import { AccountStatus, MailDialog, ProviderMark, mailError, mailRequest, providers } from './mail-ui';

type Page =
  | { kind: 'providers' | 'accounts' }
  | { kind: 'add'; provider: ProviderId }
  | { kind: 'oauth'; provider: OAuthProviderId }
  | { kind: 'account' | 'group' | 'reauthorize' | 'remove'; accountId: string };

const oauthSetup = {
  gmail: {
    help: '在同一个 Google Cloud 项目中启用 Gmail API 并创建「桌面应用」类型的客户端。如果应用面向外部用户且处于测试状态，请将要连接的 Gmail 地址添加为测试用户。',
    links: [
      { label: '启用 Gmail API', href: 'https://console.cloud.google.com/apis/library/gmail.googleapis.com' },
      { label: '创建 OAuth 客户端', href: 'https://console.cloud.google.com/auth/clients' },
    ],
  },
  outlook: {
    help: '注册支持个人 Microsoft 账号的应用。在「身份验证」中添加「移动和桌面应用程序」平台，填入重定向 URI http://localhost 并启用公共客户端流。然后在 Outlook.com 中开启 IMAP。',
    links: [
      { label: '打开应用注册', href: 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade' },
      { label: '打开 IMAP 设置', href: 'https://go.microsoft.com/fwlink/?linkid=875424' },
    ],
  },
} satisfies Record<OAuthProviderId, { help: string; links: { label: string; href: `https://${string}` }[] }>;

function OAuthSetup({ provider }: { provider: OAuthProviderId }) {
  const [linkError, setLinkError] = useState('');
  const { help, links } = oauthSetup[provider];

  return (
    <>
      <p className="form-hint">{help}</p>
      <div className="account-actions">
        {links.map(({ label, href }) => (
          <button key={href} type="button" className="quiet-button" onClick={async () => {
            setLinkError('');
            try {
              await mailRequest(window.mailManager.openMailLink(href));
            } catch (cause) {
              setLinkError(mailError(cause, '无法在默认浏览器中打开链接，请重试。'));
            }
          }}>
            <ArrowSquareOutIcon size={15} aria-hidden="true" />{label}
          </button>
        ))}
      </div>
      {linkError && <p className="form-error" role="alert">{linkError}</p>}
    </>
  );
}

function ServerFields({ protocol }: { protocol: 'IMAP' | 'SMTP' }) {
  const [security, setSecurity] = useState<MailServer['security']>('tls');
  const suggestedPort = protocol === 'IMAP' ? (security === 'tls' ? 993 : 143) : (security === 'tls' ? 465 : 587);

  return (
    <fieldset className="server-fields">
      <legend>{protocol}</legend>
      <label>主机 <input name={`${protocol}Host`} aria-label={`${protocol} 主机`} spellCheck={false} required /></label>
      <label>端口 <input key={security} name={`${protocol}Port`} aria-label={`${protocol} 端口`} type="number" min="1" max="65535" defaultValue={suggestedPort} required /></label>
      <label>加密方式
        <select name={`${protocol}Security`} aria-label={`${protocol} 加密方式`} value={security} onChange={(event) => setSecurity(event.currentTarget.value as MailServer['security'])}>
          <option value="tls">SSL/TLS</option>
          <option value="starttls">STARTTLS</option>
        </select>
      </label>
    </fieldset>
  );
}

export function AccountDialog({ workspace, initialPage, onClose, onUpdate, onConnect, onRemove, onConfigure }: {
  workspace: WorkspaceState;
  initialPage: 'providers' | 'accounts';
  onClose: () => void;
  onUpdate: (account: MailAccount) => void;
  onConnect: (account: MailAccount, selectAccount: boolean) => void;
  onRemove: (accountId: string) => void;
  onConfigure: (provider: OAuthProviderId) => void;
}) {
  const [page, setPage] = useState<Page>({ kind: initialPage });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pendingIdentity, setPendingIdentity] = useState({ name: '', email: '' });
  const account = 'accountId' in page ? workspace.accounts.find(({ id }) => id === page.accountId) : undefined;
  const provider = 'provider' in page ? page.provider : account?.provider;
  const oauthProvider = provider === 'gmail' || provider === 'outlook' ? provider : undefined;
  const title = {
    providers: '添加账号',
    accounts: '管理账号',
    add: '连接邮箱',
    oauth: '配置 OAuth 客户端',
    account: '账号设置',
    group: '编辑分组',
    reauthorize: '重新授权',
    remove: '移除账号',
  }[page.kind];

  function show(nextPage: Page) {
    setError('');
    setPage(nextPage);
  }

  function back() {
    if (page.kind === 'oauth') show({ kind: 'add', provider: page.provider });
    else if (page.kind === 'add') show({ kind: 'providers' });
    else if (page.kind === 'group' || page.kind === 'reauthorize' || page.kind === 'remove') show({ kind: 'account', accountId: page.accountId });
    else show({ kind: 'accounts' });
  }

  async function perform(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    const password = (name: string) => String(data.get(name) ?? '');
    const server = (protocol: 'IMAP' | 'SMTP'): MailServer => ({
      host: field(`${protocol}Host`),
      port: Number(field(`${protocol}Port`)),
      security: field(`${protocol}Security`) as MailServer['security'],
    });
    for (const secret of form.querySelectorAll<HTMLInputElement>('input[type="password"]')) secret.value = '';

    setError('');
    setBusy(true);
    try {
      if (page.kind === 'oauth') {
        await mailRequest(window.mailManager.setOAuthClient({
          provider: page.provider, clientId: field('clientId'), clientSecret: password('clientSecret') || undefined,
        }));
        onConfigure(page.provider);
        show({ kind: 'add', provider: page.provider });
      } else if (page.kind === 'add') {
        const input: AddAccountInput = {
          provider: page.provider, name: field('name'), email: field('email'), password: password('password') || undefined,
        };
        if (page.provider === 'custom') {
          input.connection = {
            username: field('username') || input.email!,
            imap: server('IMAP'),
            smtp: server('SMTP'),
            smtpUsername: field('smtpUsername') || undefined,
          };
          input.smtpPassword = password('smtpPassword') || undefined;
        }
        onConnect(await mailRequest(window.mailManager.addAccount(input)), true);
      } else if (page.kind === 'reauthorize') {
        onConnect(await mailRequest(window.mailManager.reauthorizeAccount(page.accountId,
          password('password') || undefined, password('smtpPassword') || undefined)), false);
      } else if (page.kind === 'account') {
        const updated = await mailRequest(window.mailManager.renameAccount(page.accountId, field('name')));
        onUpdate(updated);
        show({ kind: 'accounts' });
      } else if (page.kind === 'group') {
        onUpdate(await mailRequest(window.mailManager.setAccountGroup(page.accountId, field('groupName'))));
        show({ kind: 'account', accountId: page.accountId });
      } else if (page.kind === 'remove') {
        await mailRequest(window.mailManager.removeAccount(page.accountId));
        onRemove(page.accountId);
      }
    } catch (cause) {
      setError(mailError(cause, '操作失败，请重试。'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <MailDialog title={title} onClose={onClose} busy={busy}>
      {page.kind === 'providers' ? (
        <div className="dialog-body">
          {!workspace.credentialsAvailable && <p className="form-error" role="alert">系统凭据存储不可用。恢复后即可连接邮箱。</p>}
          <p className="dialog-intro">选择邮箱服务商</p>
          <div className="provider-list">
            {(Object.keys(providers) as ProviderId[]).map((id) => (
              <button key={id} type="button" className="provider-option" aria-label={providers[id].name}
                disabled={!workspace.credentialsAvailable} onClick={() => {
                  setPendingIdentity({ name: '', email: '' });
                  show({ kind: 'add', provider: id });
                }}>
                <ProviderMark provider={id} />
                <span><strong>{providers[id].name}</strong><small>{providers[id].auth}</small></span>
                <CaretRightIcon size={15} aria-hidden="true" />
              </button>
            ))}
          </div>
          {initialPage === 'accounts' && <button className="quiet-button dialog-back" type="button" onClick={back}>
            <ArrowLeftIcon size={15} aria-hidden="true" />返回账号列表
          </button>}
        </div>
      ) : page.kind === 'accounts' ? (
        <div className="dialog-body">
          {workspace.accounts.length === 0 && <p className="dialog-intro">暂无邮箱账号</p>}
          <ul className="managed-accounts">
            {workspace.accounts.map((item) => (
              <li key={item.id}>
                <button type="button" className="managed-account" aria-label={`设置 ${item.name}（${item.email}）`}
                  onClick={() => show({ kind: 'account', accountId: item.id })}>
                  <ProviderMark provider={item.provider} />
                  <span><strong>{item.name}</strong><small>{item.email}</small></span>
                  <CaretRightIcon size={15} aria-hidden="true" />
                </button>
                <AccountStatus account={item} />
              </li>
            ))}
          </ul>
          <button className="primary-button" type="button" onClick={() => show({ kind: 'providers' })}>
            <PlusIcon size={16} aria-hidden="true" />添加账号
          </button>
        </div>
      ) : (
        <form key={page.kind} className="dialog-form" onSubmit={(event) => void perform(event)}>
          <div className="dialog-body">
            <fieldset disabled={busy} className="dialog-fields">
              {provider && (
                <div className="dialog-account">
                  <ProviderMark provider={provider} />
                  <span><strong>{account?.name ?? providers[provider].name}</strong>{account && <small>{account.email}</small>}</span>
                </div>
              )}
              {page.kind === 'add' && (
                <>
                  <div className="field-pair">
                    <label>账号名称<input name="name" autoFocus autoComplete="off" placeholder="例如 个人邮箱" defaultValue={pendingIdentity.name} maxLength={80} /></label>
                    <label>邮箱地址<input type="email" name="email" autoComplete="email" spellCheck={false} defaultValue={pendingIdentity.email} required={!oauthProvider} /></label>
                  </div>
                  {oauthProvider ? (
                    <div className="form-note">
                      <p>{workspace.oauthConfigured[oauthProvider] ? providers[oauthProvider].help
                        : `首次连接 ${providers[oauthProvider].name} 需要配置本机 OAuth 客户端。`}</p>
                      <button type="button" className="quiet-button" onClick={(event) => {
                        const data = new FormData(event.currentTarget.form!);
                        setPendingIdentity({ name: String(data.get('name')), email: String(data.get('email')) });
                        show({ kind: 'oauth', provider: oauthProvider });
                      }}>{workspace.oauthConfigured[oauthProvider] ? '更换 OAuth 客户端' : '配置 OAuth 客户端'}</button>
                    </div>
                  ) : (
                    <>
                      <p className="form-hint" id="account-connection-help">{providers[page.provider].help}</p>
                      <label>{providers[page.provider].auth}
                        <input type="password" name="password" autoComplete="new-password" aria-describedby="account-connection-help" required />
                      </label>
                      {page.provider === 'custom' && (
                        <>
                          <ServerFields protocol="IMAP" />
                          <ServerFields protocol="SMTP" />
                          <label>收件用户名 <input name="username" placeholder="默认使用邮箱地址" spellCheck={false} /></label>
                          <div className="field-pair">
                            <label>SMTP 用户名（选填） <input name="smtpUsername" placeholder="默认使用收件用户名" spellCheck={false} /></label>
                            <label>SMTP 密码（选填） <input type="password" name="smtpPassword" placeholder="默认使用收件密码" autoComplete="new-password" /></label>
                          </div>
                        </>
                      )}
                    </>
                  )}
                </>
              )}
              {page.kind === 'oauth' && (
                <>
                  <OAuthSetup provider={page.provider} />
                  {workspace.oauthConfigured[page.provider] && <p className="form-hint">更换客户端 ID 后，此服务已有账号需要重新授权。</p>}
                  <label>客户端 ID <input name="clientId" spellCheck={false} autoComplete="off" autoFocus required
                    placeholder={page.provider === 'outlook' ? 'Application (client) ID' : undefined} /></label>
                  {page.provider === 'gmail' && (
                    <label>客户端密钥（选填） <input name="clientSecret" type="password" autoComplete="new-password" /></label>
                  )}
                </>
              )}
              {page.kind === 'account' && account && (
                <>
                  <AccountStatus account={account} />
                  <label>账号名称 <input name="name" defaultValue={account.name} maxLength={80} required /></label>
                  <div className="account-group-setting">
                    <span>自定义分组 <strong>{account.groupName ?? '未分组'}</strong></span>
                    <button type="button" className="quiet-button" onClick={() => show({ kind: 'group', accountId: account.id })}>编辑分组</button>
                  </div>
                  <div className="account-actions">
                    <button type="button" className="quiet-button" onClick={() => show({ kind: 'reauthorize', accountId: account.id })}>重新授权</button>
                    <button type="button" className="quiet-button danger-button" onClick={() => show({ kind: 'remove', accountId: account.id })}>移除账号</button>
                  </div>
                </>
              )}
              {page.kind === 'group' && account && <>
                <label>分组名称 <input name="groupName" defaultValue={account.groupName ?? ''} maxLength={80}
                  autoComplete="off" aria-describedby="group-name-hint" autoFocus /></label>
                <p className="form-hint" id="group-name-hint">同名账号归入同一组。留空保存可清除分组。</p>
              </>}
              {page.kind === 'reauthorize' && provider && (
                <>
                  <p className="form-hint">{providers[provider].help}</p>
                  {!oauthProvider && <label>{providers[provider].auth}<input type="password" name="password" autoComplete="new-password" autoFocus required /></label>}
                  {provider === 'custom' && <label>SMTP 密码（选填） <input type="password" name="smtpPassword" autoComplete="new-password" placeholder="默认使用新的收件密码" /></label>}
                </>
              )}
              {page.kind === 'remove' && (
                <p className="form-hint">确认从此设备移除此账号及其本地邮件缓存。邮箱服务商上的邮件会保留。</p>
              )}
              {error && <p className="form-error" role="alert">{error}</p>}
              {busy && oauthProvider && (page.kind === 'add' || page.kind === 'reauthorize') &&
                <p className="form-hint" role="status">请在系统浏览器完成授权。</p>}
            </fieldset>
          </div>
          <footer className="dialog-footer">
            <button type="button" className="quiet-button" disabled={busy} onClick={back}>返回</button>
            {!(page.kind === 'add' && oauthProvider && !workspace.oauthConfigured[oauthProvider]) && (
              <button type="submit" className={page.kind === 'remove' ? 'quiet-button danger-button' : 'primary-button'} disabled={busy}>
                {!busy && oauthProvider && (page.kind === 'add' || page.kind === 'reauthorize') && <ArrowSquareOutIcon size={16} aria-hidden="true" />}
                {busy ? '正在处理…' : page.kind === 'remove' ? '确认移除' : page.kind === 'account' ? '保存名称' : page.kind === 'group' ? '保存分组' : page.kind === 'oauth' ? '保存配置' :
                  oauthProvider ? '打开浏览器授权' : page.kind === 'reauthorize' ? '重新连接' : '连接邮箱'}
              </button>
            )}
          </footer>
        </form>
      )}
    </MailDialog>
  );
}
