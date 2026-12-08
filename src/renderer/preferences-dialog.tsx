import { ArrowsClockwiseIcon, DownloadSimpleIcon, MoonIcon, SunIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { AppUpdateInfo, MailReadingMode, MailResult, MailTheme, WorkspaceState } from '../shared/mail';
import { DotRemoteSettings } from './dot-remote';
import { DotSettings } from './dot-settings';
import { MailStorageSettings } from './mail-storage-settings';
import { MailDialog, mailError, mailRequest } from './mail-ui';

export function PreferencesDialog({ theme, workspace, onThemeChange, onReadingModeChange, onCloseToTrayChange, onClose }: {
  theme: MailTheme;
  workspace: WorkspaceState | null;
  onThemeChange: (theme: MailTheme) => void;
  onReadingModeChange: (mode: MailReadingMode) => void;
  onCloseToTrayChange: (enabled: boolean) => void;
  onClose: () => void;
}) {
  const [page, setPage] = useState<'settings' | 'storage' | 'dot' | 'remote'>('settings');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [update, setUpdate] = useState<AppUpdateInfo>();
  const [updatePending, setUpdatePending] = useState(false);
  const [updateError, setUpdateError] = useState('');
  const currentVersion = workspace?.appVersion ?? update?.currentVersion;
  const status = update?.status ?? 'idle';
  const checkDisabled = updatePending || status === 'checking' || status === 'downloading' ||
    status === 'downloaded' || status === 'installing';

  useEffect(() => {
    let active = true;
    let receivedEvent = false;
    const unsubscribe = window.mailManager.onUpdateState((state) => {
      receivedEvent = true;
      setUpdate(state);
    });
    void window.mailManager.getUpdateState().then((state) => {
      if (active && !receivedEvent) setUpdate(state);
    }).catch(() => {
      if (active && !receivedEvent) setUpdateError('无法读取更新状态，请重试。');
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  async function savePreference<T>(next: T, request: (value: T) => Promise<MailResult<null>>, onSaved: (value: T) => void, fallback: string) {
    setPending(true);
    setError('');
    try {
      await mailRequest(request(next));
      onSaved(next);
    } catch (cause) {
      setError(mailError(cause, fallback));
    } finally {
      setPending(false);
    }
  }

  async function runUpdate(request: () => Promise<MailResult<null>>, fallback: string) {
    if (updatePending) return;
    setUpdatePending(true);
    setUpdateError('');
    try {
      await mailRequest(request());
    } catch (cause) {
      setUpdateError(mailError(cause, fallback));
    } finally {
      setUpdatePending(false);
    }
  }

  const title = { settings: '设置', storage: '邮件占用空间', dot: 'Dot', remote: '远程安装与管理' }[page];

  return (
    <MailDialog title={title} busy={pending} onClose={onClose}>
      {page === 'settings' && <div className="dialog-body">
        <h3 className="preferences-label">外观</h3>
        <div className="theme-options" role="group" aria-label="主题">
          <button type="button" className="theme-option" aria-pressed={theme === 'light'}
            disabled={pending} onClick={() => {
              if (theme !== 'light') void savePreference('light', window.mailManager.setTheme, onThemeChange, '无法保存主题，请重试。');
            }}>
            <SunIcon size={22} aria-hidden="true" />白昼
          </button>
          <button type="button" className="theme-option" aria-pressed={theme === 'dark'}
            disabled={pending} onClick={() => {
              if (theme !== 'dark') void savePreference('dark', window.mailManager.setTheme, onThemeChange, '无法保存主题，请重试。');
            }}>
            <MoonIcon size={22} aria-hidden="true" />黑夜
          </button>
        </div>
        {workspace && <>
          <div className="preferences-section preferences-row">
            <label className="preferences-label" htmlFor="reading-mode">默认阅读格式</label>
            <select id="reading-mode" value={workspace.readingMode} disabled={pending}
              onChange={(event) => void savePreference(event.currentTarget.value as MailReadingMode,
                window.mailManager.setReadingMode, onReadingModeChange, '无法保存默认阅读格式，请重试。')}>
              <option value="html">格式化正文</option>
              <option value="text">纯文本</option>
            </select>
          </div>
          <section className="preferences-section" aria-labelledby="preferences-window-title">
            <h3 className="preferences-label" id="preferences-window-title">窗口行为</h3>
            <label className="preferences-toggle">
              <input type="checkbox" checked={workspace.closeToTray} disabled={pending}
                onChange={(event) => void savePreference(event.currentTarget.checked, window.mailManager.setCloseToTray,
                  onCloseToTrayChange, '无法保存窗口行为，请重试。')} />
              关闭窗口时最小化到系统托盘
            </label>
          </section>
        </>}
        {pending && <p className="form-hint" role="status">正在保存设置…</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <section className="preferences-section dot-row" aria-labelledby="preferences-storage-title">
          <h3 className="preferences-label" id="preferences-storage-title">邮件占用空间</h3>
          <button type="button" className="quiet-button" onClick={() => setPage('storage')}>查看占用空间</button>
        </section>
        <section className="preferences-section" aria-labelledby="preferences-updates-title">
          <h3 className="preferences-label" id="preferences-updates-title">软件更新</h3>
          <p className="preferences-version">当前版本 <strong>{currentVersion ?? '—'}</strong></p>
          <div className="preferences-update-actions">
            <button type="button" className="quiet-button preferences-check-button" aria-disabled={checkDisabled || undefined}
              onClick={() => {
                if (!checkDisabled) void runUpdate(window.mailManager.checkForUpdates, '无法检查更新，请重试。');
              }}>
              <ArrowsClockwiseIcon size={16} aria-hidden="true" />检查更新
            </button>
            {(status === 'available' || status === 'downloading') && (
              <button type="button" className="quiet-button" aria-disabled={updatePending || status === 'downloading' || undefined}
                onClick={() => {
                  if (status === 'available') void runUpdate(window.mailManager.downloadUpdate, '无法下载更新，请重试。');
                }}>
                <DownloadSimpleIcon size={16} aria-hidden="true" />
                {status === 'downloading' ? '正在下载…' : (updateError || update?.error) ? '重新下载' : '下载更新'}
              </button>
            )}
            {(status === 'downloaded' || status === 'installing') && (
              <button type="button" className="quiet-button preferences-check-button" aria-disabled={updatePending || status === 'installing' || undefined}
                onClick={() => {
                  if (status === 'downloaded') void runUpdate(window.mailManager.installUpdate, '无法启动更新安装，请重试。');
                }}>
                <ArrowsClockwiseIcon size={16} aria-hidden="true" />安装并重启
              </button>
            )}
          </div>
          <p className="form-hint preferences-update-feedback" role="status">
            {status === 'checking' && '正在检查更新…'}
            {update?.status === 'available' && `发现新版本 ${update.latestVersion}。`}
            {status === 'current' && '已是最新版本。'}
            {status === 'unpublished' && '暂无稳定版本发布。'}
            {update?.status === 'downloading' && `正在下载版本 ${update.latestVersion}…`}
            {update?.status === 'downloaded' && `版本 ${update.latestVersion} 已下载。确认安装后，MailManager 会关闭并重新打开。`}
            {status === 'installing' && '正在启动安装…'}
          </p>
          {update?.status === 'downloading' && (
            <div className="preferences-update-progress">
              <progress aria-label="更新下载进度" value={update.percent ?? undefined} max={100} />
              {update.percent !== null && <span aria-hidden="true">{update.percent}%</span>}
            </div>
          )}
          {(updateError || update?.error) && <p className="form-error preferences-update-feedback" role="alert">{updateError || update?.error}</p>}
        </section>
        <section className="preferences-section dot-row" aria-labelledby="preferences-dot-title">
          <h3 className="preferences-label" id="preferences-dot-title">Dot</h3>
          <button type="button" className="quiet-button" onClick={() => setPage('dot')}>配置 Dot</button>
        </section>
      </div>}
      {page === 'storage' && <MailStorageSettings onBack={() => setPage('settings')} />}
      {page === 'dot' && <DotSettings accounts={workspace?.accounts ?? []} onBack={() => setPage('settings')} onRemote={() => setPage('remote')} />}
      {page === 'remote' && <DotRemoteSettings onBack={() => setPage('dot')} />}
    </MailDialog>
  );
}
