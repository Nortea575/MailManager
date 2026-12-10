import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { gt, lte, parse } from 'semver';
import type { AppUpdateInfo } from '../shared/mail';
import { MailError } from './adapter';
import type { NativePlatform } from './platform';

const releaseRepo = 'Nortea575/MailManager';
const releaseApi = `https://api.github.com/repos/${releaseRepo}/releases/latest`;

interface Installer {
  version: string;
  filename: string;
  size: number;
  sha256: string;
  url: string;
}

async function latestInstaller(fetchRelease: typeof fetch, currentVersion: string): Promise<Installer | null> {
  const response = await fetchRelease(releaseApi, {
    headers: { Accept: 'application/vnd.github+json' },
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  if (response.status === 404) throw new MailError('missing', 'GitHub 暂无可用的发布版本。');
  if (!response.ok) throw new MailError('network', `GitHub 返回 HTTP ${response.status}，请稍后重试。`);
  const release = await response.json() as {
    tag_name?: unknown;
    draft?: unknown;
    prerelease?: unknown;
    assets?: { name: unknown; state: unknown; size: unknown; digest: unknown }[];
  };
  const version = typeof release?.tag_name === 'string' ? parse(release.tag_name) : null;
  if (!version || version.prerelease.length || release.tag_name !== 'v' + version.version ||
    release.draft !== false || release.prerelease !== false) {
    throw new MailError('missing', 'GitHub 返回的发布信息缺少有效的稳定版本。');
  }
  if (!gt(version, currentVersion)) return null;

  const filename = `MailManager-${version.version}-Windows-x64-Setup.exe`;
  const asset = Array.isArray(release.assets) ? release.assets.find(item => item?.name === filename) : undefined;
  if (!asset || asset.state !== 'uploaded' || typeof asset.size !== 'number' ||
    !Number.isSafeInteger(asset.size) || asset.size <= 0 ||
    typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
    throw new MailError('missing', '此版本缺少可校验的 Windows x64 安装包，请稍后重试。');
  }
  return {
    version: version.version, filename, size: asset.size, sha256: asset.digest.slice(7),
    url: `https://github.com/${releaseRepo}/releases/download/${release.tag_name}/${filename}`,
  };
}

async function verifyInstaller(path: string, asset: Installer): Promise<boolean> {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      size += chunk.length;
      if (size > asset.size) return false;
      hash.update(chunk);
    }
    return size === asset.size && hash.digest('hex') === asset.sha256;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export class AppUpdates {
  private state: AppUpdateInfo;
  private installer: Installer | null = null;
  private readonly pendingFolder: string;

  constructor(
    private readonly currentVersion: string,
    private readonly cacheFolder: string,
    private readonly desktop: Pick<NativePlatform, 'installUpdate'>,
    private readonly notify: (state: AppUpdateInfo) => void,
    private readonly fetchRelease = fetch,
  ) {
    this.state = { status: 'idle', currentVersion };
    this.pendingFolder = join(cacheFolder, 'pending');
  }

  getState(): AppUpdateInfo {
    return this.state;
  }

  async cleanupInstalled(): Promise<void> {
    try {
      const names = await readdir(this.pendingFolder).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      const oldFiles = names.filter(name => {
        const match = /^MailManager-(\d+\.\d+\.\d+)-Windows-x64-Setup\.exe(?:\.download)?$/u.exec(name);
        return match && lte(match[1], this.currentVersion);
      });
      await Promise.all([
        ...oldFiles.map(name => rm(join(this.pendingFolder, name), { force: true })),
        rm(join(this.cacheFolder, 'installer.exe'), { force: true }),
      ]);
    } catch {
      if (this.state.status === 'idle') {
        this.setState({ ...this.state, error: '暂未清理旧版更新缓存。' });
      }
    }
  }

  async check(): Promise<null> {
    if (['checking', 'downloading', 'downloaded', 'installing'].includes(this.state.status)) return null;

    const currentVersion = this.currentVersion;
    this.setState({ status: 'checking', currentVersion });
    try {
      this.installer = await latestInstaller(this.fetchRelease, currentVersion);
      if (!this.installer) {
        this.setState({ status: 'current', currentVersion });
        return null;
      }
      const { version: latestVersion, filename } = this.installer;
      const downloaded = await verifyInstaller(join(this.pendingFolder, filename), this.installer);
      this.setState({ status: downloaded ? 'downloaded' : 'available', currentVersion, latestVersion });
      return null;
    } catch (cause) {
      const error = cause instanceof MailError ? cause : new MailError('network', '无法读取更新信息，请稍后重试。');
      this.setState({ status: 'idle', currentVersion, error: error.message });
      throw error;
    }
  }

  async download(): Promise<null> {
    if (this.state.status === 'downloading') return null;
    const asset = this.installer;
    if (this.state.status !== 'available' || !asset) throw new MailError('invalid', '请先检查是否有可下载的更新。');

    const currentVersion = this.currentVersion;
    const latestVersion = asset.version;
    const path = join(this.pendingFolder, asset.filename);
    const partial = path + '.download';
    this.setState({ status: 'downloading', currentVersion, latestVersion, percent: 0 });
    try {
      await mkdir(this.pendingFolder, { recursive: true });
      const response = await this.fetchRelease(asset.url, { signal: AbortSignal.timeout(10 * 60_000) });
      if (!response.ok || !response.body) throw new MailError('network', '下载更新失败，请重试。');
      const expectedHost = new URL(response.url || asset.url);
      if (expectedHost.protocol !== 'https:' ||
        !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(expectedHost.hostname)) {
        await response.body.cancel();
        throw new MailError('network', '更新包下载地址无效。');
      }
      let received = 0;
      let percent = 0;
      const hash = createHash('sha256');
      await pipeline(Readable.fromWeb(response.body as unknown as import('node:stream/web').ReadableStream), new Transform({
        transform: (chunk: Buffer, _encoding, next) => {
          received += chunk.length;
          if (received > asset.size) return next(new MailError('network', '更新包大小校验失败。'));
          hash.update(chunk);
          const progress = Math.min(99, Math.floor(received * 100 / asset.size));
          if (progress !== percent) {
            percent = progress;
            this.setState({ status: 'downloading', currentVersion, latestVersion, percent });
          }
          next(null, chunk);
        },
      }), createWriteStream(partial));
      if (received !== asset.size || hash.digest('hex') !== asset.sha256) {
        throw new MailError('network', '更新包校验失败，请重新下载。');
      }
      await rename(partial, path);
      this.setState({ status: 'downloaded', currentVersion, latestVersion });
    } catch (cause) {
      await rm(partial, { force: true }).catch(() => {
        // The next attempt opens the same temporary file for writing.
      });
      const error = cause instanceof MailError ? cause : new MailError('network', '下载更新失败，请重试。');
      this.setState({ status: 'available', currentVersion, latestVersion, error: error.message });
      throw error;
    }
    return null;
  }

  async install(): Promise<null> {
    if (this.state.status === 'installing') return null;
    const asset = this.installer;
    if (this.state.status !== 'downloaded' || !asset) throw new MailError('invalid', '请先下载更新。');

    const { currentVersion, latestVersion } = this.state;
    this.setState({ status: 'installing', currentVersion, latestVersion });
    const path = join(this.pendingFolder, asset.filename);
    if (!await verifyInstaller(path, asset).catch(() => false)) {
      this.setState({ status: 'available', currentVersion, latestVersion, error: '更新包校验失败，请重新下载。' });
      throw new MailError('invalid', '更新包校验失败，请重新下载。');
    }
    try {
      await this.desktop.installUpdate(path);
    } catch {
      const error = new MailError('storage', '无法启动更新安装，请重试。');
      this.setState({ status: 'downloaded', currentVersion, latestVersion, error: error.message });
      throw error;
    }
    return null;
  }

  private setState(state: AppUpdateInfo): void {
    this.state = state;
    this.notify(state);
  }
}
