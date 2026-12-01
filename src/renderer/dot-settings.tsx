import { ArrowLeftIcon, ArrowsClockwiseIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { DotSettingsState } from '../shared/dot';
import type { MailAccount } from '../shared/mail';
import { mailError, mailRequest, ProviderMark } from './mail-ui';

export function DotSettings({ accounts, onBack, onRemote }: {
  accounts: MailAccount[];
  onBack: () => void;
  onRemote: () => void;
}) {
  const [state, setState] = useState<DotSettingsState>();
  const [origin, setOrigin] = useState('');
  const [token, setToken] = useState('');
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    void mailRequest(window.mailManager.getDotSettings()).then((result) => {
      if (!active) return;
      setState(result);
      setOrigin(result.origin ?? '');
    }).catch((cause: unknown) => {
      if (active) setError(mailError(cause, '无法加载 Dot 设置。'));
    });
    return () => { active = false; };
  }, []);

  async function connect(event: FormEvent) {
    event.preventDefault();
    setBusy('正在校验 Dot 服务…');
    setNotice('');
    setError('');
    try {
      const result = await mailRequest(window.mailManager.connectDot(origin.trim(), token.trim()));
      setState(result);
      setOrigin(result.origin ?? '');
      setToken('');
      setEditing(false);
    } catch (cause) {
      setError(mailError(cause, '无法连接 Dot 服务。'));
    } finally {
      setBusy('');
    }
  }

  async function refresh() {
    setBusy('正在读取邮箱授权…');
    setError('');
    try {
      setState(await mailRequest(window.mailManager.getDotSettings()));
    } catch (cause) {
      setError(mailError(cause, '无法读取邮箱授权。'));
    } finally {
      setBusy('');
    }
  }

  async function changeAccess(id: string, revoke: boolean) {
    setBusy(revoke ? '正在撤销授权…' : '正在开放邮箱…');
    setNotice('');
    setError('');
    try {
      if (revoke) {
        await mailRequest(window.mailManager.revokeDotAccount(id));
        setNotice('已撤销此邮箱的 Dot 授权。');
      } else {
        const result = await mailRequest(window.mailManager.shareDotAccount(id));
        setNotice(result === 'authorizing' ? '请在浏览器完成只读授权，回到这里刷新授权状态。' : '已向 Dot 开放此邮箱的只读访问。');
      }
      setState(await mailRequest(window.mailManager.getDotSettings()));
    } catch (cause) {
      setError(mailError(cause, '无法更改邮箱授权。'));
    } finally {
      setBusy('');
    }
  }

  const service = state?.service;
  const localIds = new Set(accounts.map(({ id }) => id));
  const mailboxes = [...accounts, ...(service?.shared.filter(({ id }) => !localIds.has(id)) ?? [])];

  return (
    <div className="dialog-body">
      <div className="dot-row">
        <button type="button" className="quiet-button" onClick={onBack}>
          <ArrowLeftIcon size={16} aria-hidden="true" />返回设置
        </button>
        <button type="button" className="quiet-button" onClick={onRemote}>远程安装与管理</button>
      </div>
      {!state?.origin || editing ? (
        <form className="dot-form" onSubmit={(event) => void connect(event)}>
          <fieldset className="dialog-fields" disabled={!!busy}>
            <label>Dot HTTPS 服务地址
              <input type="url" required value={origin} onChange={(event) => setOrigin(event.target.value)} placeholder="https://mailmanager.example" />
            </label>
            <label>Dot 管理密钥
              <input type="password" required autoComplete="off" value={token} onChange={(event) => setToken(event.target.value)} />
            </label>
          </fieldset>
          <div className="dot-row">
            <button type="submit" className="primary-button" disabled={!!busy}>校验并连接</button>
            {editing && <button type="button" className="quiet-button" onClick={() => { setEditing(false); setToken(''); }}>取消</button>}
          </div>
        </form>
      ) : (
        <section className="dot-section" aria-label="Dot 服务连接">
          <div className="dot-row">
            <p className="form-hint dot-detail">{state.origin}</p>
            <button type="button" className="quiet-button" disabled={!!busy} onClick={() => setEditing(true)}>更改连接</button>
          </div>
          <div className="dot-row">
            <h3 className="preferences-label">邮箱授权</h3>
            <button type="button" className="quiet-button" disabled={!!busy} onClick={() => void refresh()}>
              <ArrowsClockwiseIcon size={16} aria-hidden="true" />刷新授权
            </button>
          </div>
          {service && (mailboxes.length ? (
            <ul className="managed-accounts">
              {mailboxes.map((mailbox) => {
                const shared = service.shared.some(({ id }) => id === mailbox.id);
                const pending = service.pending.includes(mailbox.id);
                const enabled = shared || pending;
                const available = mailbox.provider !== 'gmail' && mailbox.provider !== 'outlook' || service.oauth[mailbox.provider];
                return (
                  <li className="dot-grant" key={mailbox.id}>
                    <div className="dialog-account">
                      <ProviderMark provider={mailbox.provider} />
                      <div>
                        <strong>{mailbox.name}</strong>
                        <small>{mailbox.email}</small>
                        <small>{pending ? '等待浏览器授权' : shared ? '只读访问已开放' : available ? '未开放' : '服务端待配置只读授权'}</small>
                      </div>
                    </div>
                    <button type="button" className="quiet-button" disabled={!!busy || (!enabled && !available)}
                      aria-label={`${enabled ? '撤销' : '开放'} ${mailbox.name}`}
                      onClick={() => void changeAccess(mailbox.id, enabled)}>
                      {enabled ? '撤销' : '开放只读访问'}
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : <p className="form-hint">请先在工作台添加邮箱。</p>)}
        </section>
      )}
      {(error || state?.issue) && <p className="form-error" role="alert">{error || state?.issue}</p>}
      {(notice || busy) && <p className="form-hint" role="status">{busy || notice}</p>}
    </div>
  );
}
