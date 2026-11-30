import { app, net, shell } from 'electron';
import { gt, parse } from 'semver';
import type { AppUpdateInfo } from '../shared/mail';
import { MailError } from './adapter';

const releaseApiUrl = 'https://api.github.com/repos/Nortea575/MailManager/releases/latest';
const releasePageUrl = 'https://github.com/Nortea575/MailManager/releases/latest';

interface GitHubRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

export async function checkForUpdates(): Promise<AppUpdateInfo> {
  const currentVersion = app.getVersion();
  const signal = AbortSignal.timeout(10_000);
  let release: GitHubRelease | null;

  try {
    const response = await net.fetch(releaseApiUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      credentials: 'omit',
      redirect: 'error',
      signal,
    });
    if (response.status === 404) return { status: 'unpublished', currentVersion };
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
  if (!Array.isArray(release.assets) || !release.assets.some(
    (asset) => asset?.name === installer && asset.state === 'uploaded' && typeof asset.size === 'number' && asset.size > 0,
  )) {
    throw new MailError('missing', '此版本缺少 Windows x64 安装包，请稍后重试。');
  }

  return { status: gt(latest, currentVersion) ? 'available' : 'current', currentVersion, latestVersion };
}

export async function openUpdateChannel(): Promise<null> {
  try {
    await shell.openExternal(releasePageUrl);
  } catch {
    throw new MailError('config', '无法打开发布页，请检查系统默认浏览器设置。');
  }
  return null;
}
