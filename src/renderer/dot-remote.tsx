import { ArrowLeftIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import type { DotRemoteAction, DotRemoteState, DotRemoteStatus, DotRemoteTarget } from '../shared/dot';
import { mailError, mailRequest } from './mail-ui';

const emptyTarget: DotRemoteTarget = { host: '', port: 22, username: 'mailmanager-dot', fingerprint: '', keyFile: null };
const statusLabels: Record<DotRemoteStatus['service'], string> = {
  missing: '未安装', active: '运行中', inactive: '已停止', failed: '启动失败',
};

export function DotRemoteSettings({ onBack }: { onBack: () => void }) {
  const [target, setTarget] = useState(emptyTarget);
  const [state, setState] = useState<DotRemoteState>();
  const [modified, setModified] = useState(false);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const status = modified ? undefined : state?.status;

  useEffect(() => {
    let active = true;
    void mailRequest(window.mailManager.getDotRemote()).then((result) => {
      if (!active) return;
      setState(result);
      setTarget(result.target ?? emptyTarget);
    }).catch((cause: unknown) => {
      if (active) setError(mailError(cause, '无法读取远程服务设置。'));
    });
    return () => { active = false; };
  }, []);

  function change(next: Partial<DotRemoteTarget>) {
    setTarget((current) => ({ ...current, ...next }));
    setModified(true);
    setNotice('');
  }

  async function chooseIdentity() {
    try {
      const path = await mailRequest(window.mailManager.chooseDotIdentity());
      if (path) change({ keyFile: path });
    } catch (cause) {
      setError(mailError(cause, '无法选择 SSH 私钥。'));
    }
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    setBusy('正在校验主机指纹和安装授权…');
    setNotice('');
    setError('');
    try {
      const result = await mailRequest(window.mailManager.verifyDotRemote(target));
      setState(result);
      setTarget(result.target ?? emptyTarget);
      setModified(false);
      setNotice('主机身份和服务端授权已通过校验。');
    } catch (cause) {
      setModified(true);
      setError(mailError(cause, '服务器校验未完成。'));
    } finally {
      setBusy('');
    }
  }

  async function manage(action: DotRemoteAction) {
    setBusy(action === 'install' ? '正在传输和校验 Dot 安装包…' : '正在操作服务…');
    setNotice('');
    setError('');
    try {
      const result = await mailRequest(window.mailManager.manageDotRemote(action));
      setState(result);
      setNotice(action === 'install' ? 'Dot 服务安装完成。' : '已读取服务器状态。');
    } catch (cause) {
      setModified(true);
      setError(mailError(cause, '服务器未完成此操作。'));
    } finally {
      setBusy('');
    }
  }

  return (
    <div className="dialog-body">
      <button type="button" className="quiet-button" onClick={onBack}><ArrowLeftIcon size={16} aria-hidden="true" />返回 Dot</button>
      <form className="dot-form" onSubmit={(event) => void verify(event)}>
        <fieldset className="dialog-fields" disabled={!!busy || !state}>
          <div className="dot-host-fields">
            <label>服务器域名或 IP
              <input required value={target.host} onChange={(event) => change({ host: event.target.value })} />
            </label>
            <label>SSH 端口
              <input type="number" required min={1} max={65535} value={target.port || ''}
                onChange={(event) => change({ port: event.target.valueAsNumber })} />
            </label>
          </div>
          <label>SSH 维护用户
            <input required value={target.username} onChange={(event) => change({ username: event.target.value })} />
          </label>
          <label>服务器 SSH 指纹
            <input required placeholder="SHA256:…" spellCheck={false} value={target.fingerprint}
              onChange={(event) => change({ fingerprint: event.target.value })} />
          </label>
          <div className="dot-row">
            <p className="form-hint dot-detail" title={target.keyFile ?? undefined}>
              {target.keyFile?.split(/[\\/]/).pop() ?? '使用本机默认 SSH 密钥'}
            </p>
            <div className="dot-actions">
              <button type="button" className="quiet-button" onClick={() => void chooseIdentity()}>选择私钥</button>
              {target.keyFile && <button type="button" className="quiet-button" onClick={() => change({ keyFile: null })}>恢复默认</button>}
            </div>
          </div>
        </fieldset>
        <button type="submit" className="primary-button" disabled={!!busy || !state}>校验连接</button>
      </form>
      {status && (
        <section className="dot-section" aria-label="服务状态">
          <p className="form-hint">{statusLabels[status.service]}{status.version && ` · 服务版本 ${status.version}`}
            {state?.packageVersion && ` · 安装包 ${state.packageVersion}`}</p>
          {!status.configured && <p className="form-hint">在服务器上完成 Dot 配置后可启动服务。</p>}
          <div className="dot-actions">
            <button type="button" className="quiet-button" disabled={!!busy} onClick={() => void manage('status')}>刷新状态</button>
            <button type="button" className="quiet-button" disabled={!!busy || !state?.packageVersion}
              onClick={() => void manage('install')}>{status.version ? '覆盖安装' : '安装服务'}</button>
            {status.version && (status.service === 'active' ? <>
              <button type="button" className="quiet-button" disabled={!!busy} onClick={() => void manage('restart')}>重启</button>
              <button type="button" className="quiet-button" disabled={!!busy} onClick={() => void manage('stop')}>停止</button>
            </> : <button type="button" className="quiet-button" disabled={!!busy || !status.configured}
              onClick={() => void manage('start')}>启动</button>)}
          </div>
        </section>
      )}
      {error && <p className="form-error" role="alert">{error}</p>}
      {(busy || notice) && <p className="form-hint" role="status">{busy || notice}</p>}
    </div>
  );
}
