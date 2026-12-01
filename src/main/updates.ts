import { app, net } from 'electron';
import { NsisUpdater } from 'electron-updater';
import { gt, parse } from 'semver';
import type { AppUpdateInfo } from '../shared/mail';
import { MailError } from './adapter';

const releaseApiUrl = 'https://api.github.com/repos/Nortea575/MailManager/releases/latest';

interface GitHubRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

async function readLatestRelease() {
  const signal = AbortSignal.timeout(10_000);
  let release: GitHubRelease | null;

  try {
    const response = await net.fetch(releaseApiUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new MailError('network', `GitHub 返回 HTTP ${response.status}，请稍后重试。`);
    release = await response.json() as GitHubRelease | null;
  } catch (error) {
    if (error instanceof MailError) throw error;
    throw new MailError('network', signal.aborted
      ? '检查更新超时。请稍后重试。'
      : '无法读取 GitHub 发布信息。请检查网络后重试。');
  }

  const tag = release?.tag_name;
  const latest = typeof tag === 'string' ? parse(tag) : null;
  if (!latest || latest.prerelease.length || release?.draft !== false || release.prerelease !== false) {
    throw new MailError('network', 'GitHub 返回的发布信息缺少有效的稳定版本。');
  }

  const latestVersion = latest.build.length ? `${latest.version}+${latest.build.join('.')}` : latest.version;
  const installer = `MailManager-${latestVersion}-Windows-x64-Setup.exe`;
  const asset = Array.isArray(release.assets) && release.assets.find(
    (asset) => asset?.name === installer && asset.state === 'uploaded' && Number.isSafeInteger(asset.size) && asset.size > 0,
  );
  if (!asset) {
    throw new MailError('missing', '此版本缺少 Windows x64 安装包，请稍后重试。');
  }

  return { tag: latest.raw, version: latestVersion, installer, size: asset.size as number };
}

export class AppUpdates {
  private readonly currentVersion = app.getVersion();
  private state: AppUpdateInfo = { status: 'idle', currentVersion: this.currentVersion };

  constructor(
    private readonly notify: (state: AppUpdateInfo) => void,
    private readonly updater = new NsisUpdater(),
  ) {
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    updater.allowPrerelease = false;
    updater.allowDowngrade = false;
    updater.disableWebInstaller = true;
    updater.logger = null;

    updater.on('download-progress', ({ percent }) => {
      if (this.state.status !== 'downloading' || !Number.isFinite(percent)) return;
      const progress = Math.max(0, Math.min(100, Math.floor(percent)));
      if (progress !== this.state.percent) this.setState({ ...this.state, percent: progress });
    });
    updater.on('error', () => {
      if (this.state.status === 'installing') {
        this.setState({ ...this.state, status: 'downloaded', error: '无法启动更新安装，请重试。' });
      }
    });
  }

  getState(): AppUpdateInfo {
    return this.state;
  }

  async check(): Promise<null> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || !this.updater.isUpdaterActive()) {
      throw new MailError('config', '请在 Windows x64 安装版中检查更新。');
    }
    if (['checking', 'downloading', 'downloaded', 'installing'].includes(this.state.status)) return null;

    const currentVersion = this.currentVersion;
    this.setState({ status: 'checking', currentVersion });
    try {
      const release = await readLatestRelease();
      if (!release || !gt(release.version, currentVersion)) {
        this.setState({ status: release ? 'current' : 'unpublished', currentVersion });
        return null;
      }
      const result = await this.updater.checkForUpdates();
      const manifest = result?.updateInfo;
      const files = manifest?.files;
      const file = Array.isArray(files) && files.length === 1 ? files[0] : undefined;
      if (!result?.isUpdateAvailable || !manifest || !('tag' in manifest) || manifest.tag !== release.tag ||
        manifest.version !== release.version || 'packages' in manifest || file?.url !== release.installer ||
        file.size !== release.size || typeof file.sha512 !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(file.sha512)) {
        throw new MailError('missing', '发布信息与 Windows 安装包不一致，请稍后重新检查。');
      }
      this.setState({ status: 'available', currentVersion, latestVersion: release.version });
      return null;
    } catch (cause) {
      const error = cause instanceof MailError ? cause : new MailError('network', '无法读取更新文件，请稍后重试。');
      this.setState({ status: 'idle', currentVersion, error: error.message });
      throw error;
    }
  }

  async download(): Promise<null> {
    if (this.state.status === 'downloading') return null;
    if (this.state.status !== 'available') throw new MailError('invalid', '请先检查是否有可下载的更新。');

    const { currentVersion, latestVersion } = this.state;
    this.setState({ status: 'downloading', currentVersion, latestVersion, percent: null });
    try {
      await this.updater.downloadUpdate();
      this.setState({ status: 'downloaded', currentVersion, latestVersion });
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      const error = new MailError('network', code === 'ERR_CHECKSUM_MISMATCH' || code === 'ERR_UPDATER_INVALID_SIGNATURE'
        ? '更新包校验失败，请重新下载。'
        : '下载更新失败，请重试。');
      this.setState({ status: 'available', currentVersion, latestVersion, error: error.message });
      throw error;
    }
    return null;
  }

  install(): null {
    if (this.state.status === 'installing') return null;
    if (this.state.status !== 'downloaded') throw new MailError('invalid', '请先下载更新。');

    const { currentVersion, latestVersion } = this.state;
    this.setState({ status: 'installing', currentVersion, latestVersion });
    this.updater.quitAndInstall(true, true);
    return null;
  }

  private setState(state: AppUpdateInfo): void {
    this.state = state;
    this.notify(state);
  }
}
