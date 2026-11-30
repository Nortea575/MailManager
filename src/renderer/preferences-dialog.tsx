import { ArrowSquareOutIcon, ArrowsClockwiseIcon, MoonIcon, SunIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { AppUpdateInfo, MailTheme } from '../shared/mail';
import { MailDialog, mailError, mailRequest } from './mail-ui';

type UpdateCheck = { state: 'idle' | 'checking' } | { state: 'error'; message: string } | { state: 'done'; info: AppUpdateInfo };

export function PreferencesDialog({ theme, appVersion, onChange, onClose }: {
  theme: MailTheme;
  appVersion?: string;
  onChange: (theme: MailTheme) => void;
  onClose: () => void;
}) {
  const [pending, setPending] = useState<MailTheme | null>(null);
  const [error, setError] = useState('');
  const [update, setUpdate] = useState<UpdateCheck>({ state: 'idle' });
  const [opening, setOpening] = useState(false);
  const [channelError, setChannelError] = useState('');
  const updateInfo = update.state === 'done' ? update.info : undefined;
  const currentVersion = appVersion ?? updateInfo?.currentVersion;
  const checking = update.state === 'checking';

  async function choose(next: MailTheme) {
    if (next === theme) return;
    setPending(next);
    setError('');
    try {
      await mailRequest(window.mailManager.setTheme(next));
      onChange(next);
    } catch (cause) {
      setError(mailError(cause, '无法保存主题，请重试。'));
    } finally {
      setPending(null);
    }
  }

  async function checkForUpdates() {
    if (checking) return;
    setUpdate({ state: 'checking' });
    try {
      const info = await mailRequest(window.mailManager.checkForUpdates());
      setUpdate({ state: 'done', info });
    } catch (cause) {
      setUpdate({ state: 'error', message: mailError(cause, '无法检查更新，请重试。') });
    }
  }

  async function openReleasePage() {
    if (opening) return;
    setOpening(true);
    setChannelError('');
    try {
      await mailRequest(window.mailManager.openUpdateChannel());
    } catch (cause) {
      setChannelError(mailError(cause, '无法打开发布页，请重试。'));
    } finally {
      setOpening(false);
    }
  }

  return (
    <MailDialog title="设置" busy={pending !== null} onClose={onClose}>
      <div className="dialog-body">
        <h3 className="preferences-label">外观</h3>
        <div className="theme-options" role="group" aria-label="主题">
          <button type="button" className="theme-option" aria-pressed={theme === 'light'}
            disabled={pending !== null} onClick={() => void choose('light')}>
            <SunIcon size={22} aria-hidden="true" />白昼
          </button>
          <button type="button" className="theme-option" aria-pressed={theme === 'dark'}
            disabled={pending !== null} onClick={() => void choose('dark')}>
            <MoonIcon size={22} aria-hidden="true" />黑夜
          </button>
        </div>
        {pending && <p className="form-hint" role="status">正在保存主题…</p>}
        {error && <p className="form-error" role="alert">{error}</p>}
        <section className="preferences-updates" aria-labelledby="preferences-updates-title">
          <h3 className="preferences-label" id="preferences-updates-title">软件更新</h3>
          <p className="preferences-version">当前版本 <strong>{currentVersion ?? '—'}</strong></p>
          <div className="preferences-update-actions">
            <button type="button" className="quiet-button preferences-check-button" aria-disabled={checking || undefined}
              onClick={() => void checkForUpdates()}>
              <ArrowsClockwiseIcon size={16} aria-hidden="true" />检查更新
            </button>
            <button type="button" className="quiet-button" aria-disabled={opening || undefined}
              onClick={() => void openReleasePage()}>
              <ArrowSquareOutIcon size={16} aria-hidden="true" />打开发布页
            </button>
          </div>
          <p className="form-hint preferences-update-feedback" role="status">
            {checking && '正在检查更新…'}
            {updateInfo?.status === 'available' && (updateInfo.latestVersion
              ? `发现新版本 ${updateInfo.latestVersion}。可在发布页下载。` : '有新版本可用。可在发布页下载。')}
            {updateInfo?.status === 'current' && '已是最新版本。'}
            {updateInfo?.status === 'unpublished' && '暂无稳定版本发布。'}
          </p>
          {update.state === 'error' && <p className="form-error preferences-update-feedback" role="alert">{update.message}</p>}
          {channelError && <p className="form-error preferences-update-feedback" role="alert">{channelError}</p>}
        </section>
      </div>
    </MailDialog>
  );
}
