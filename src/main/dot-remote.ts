import { app, dialog } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdtemp, open, readFile, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { domainToASCII } from 'node:url';
import { promisify } from 'node:util';
import type { DotRemoteAction, DotRemoteState, DotRemoteStatus, DotRemoteTarget } from '../shared/dot';
import { MailError } from './adapter';
import { field } from './validation';
import type { Workspace } from './workspace';

const exec = promisify(execFile);
const targetKey = 'system:dot-remote';
const protocol = 'mailmanager-dot-admin-v1';
const releaseVersion = /^\d+\.\d+\.\d+$/;

type ReleasePackage = { version: string; sha256: string; size: number; path: string };
type RemoteCommand = DotRemoteAction | 'verify';

export class DotRemote {
  private busy = false;

  constructor(private readonly workspace: Workspace) {}

  async getSettings(): Promise<DotRemoteState> {
    const target = await this.getTarget();
    const release = await this.getPackage();
    return { target, packageVersion: release?.version ?? null };
  }

  async chooseIdentity(): Promise<string | null> {
    const result = await dialog.showOpenDialog({ title: '选择 SSH 私钥', properties: ['openFile'] });
    return result.canceled ? null : result.filePaths[0];
  }

  async verify(value: unknown): Promise<DotRemoteState> {
    const target = await this.parseTarget(value);
    const status = await this.operate(target, 'verify');
    await this.workspace.setCredential(targetKey, JSON.stringify(target));
    return { target, status, packageVersion: (await this.getPackage())?.version ?? null };
  }

  async run(value: unknown): Promise<DotRemoteState> {
    if (value !== 'status' && value !== 'install' && value !== 'start' && value !== 'stop' && value !== 'restart') {
      throw new MailError('invalid', '所选服务操作无效。');
    }
    const target = await this.getTarget();
    if (!target) throw new MailError('config', '请先校验服务器身份和安装授权。');
    const release = await this.getPackage();
    if (value === 'install' && !release) throw new MailError('missing', '此构建缺少 Dot 服务安装包。');
    const status = await this.operate(target, value, value === 'install' ? release : undefined);
    return { target, status, packageVersion: release?.version ?? null };
  }

  private async parseTarget(value: unknown): Promise<DotRemoteTarget> {
    if (!value || typeof value !== 'object') throw new MailError('invalid', '请填写服务器连接信息。');
    const input = value as Partial<DotRemoteTarget>;
    const address = field(input.host, '服务器域名或 IP', 255).trim().replace(/^\[(.*)\]$/, '$1');
    const host = isIP(address) ? address : domainToASCII(address);
    if (!isIP(host) && !/^[a-z\d](?:[a-z\d.-]*[a-z\d])?$/i.test(host)) {
      throw new MailError('invalid', '请输入服务器的域名或 IP 地址。');
    }
    const username = field(input.username, 'SSH 用户', 64).trim();
    if (!/^[a-z_][a-z\d_-]*$/i.test(username) || username.toLowerCase() === 'root') {
      throw new MailError('invalid', '请输入服务器上获授权的普通维护用户。');
    }
    const port = input.port;
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new MailError('invalid', 'SSH 端口应在 1 到 65535 之间。');
    }
    const fingerprint = field(input.fingerprint, '服务器指纹', 100).trim();
    if (!/^SHA256:[A-Za-z\d+/]{43}$/.test(fingerprint)) {
      throw new MailError('invalid', '请输入服务器提供的 Ed25519 SHA-256 指纹。');
    }
    const keyFile = input.keyFile === null ? null : field(input.keyFile, 'SSH 私钥路径', 2048);
    if (keyFile && (!isAbsolute(keyFile) || !(await stat(keyFile).catch(() => undefined))?.isFile())) {
      throw new MailError('invalid', '请选择可读的本机 SSH 私钥文件。');
    }
    return { host, port, username, fingerprint, keyFile };
  }

  private async getTarget(): Promise<DotRemoteTarget | null> {
    const value = await this.workspace.getCredential(targetKey);
    return value ? JSON.parse(value) as DotRemoteTarget : null;
  }

  private async getPackage(): Promise<ReleasePackage | undefined> {
    const directory = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'out', 'dot-package');
    const archive = join(directory, 'dot-server.tar.gz');
    let manifest: Omit<ReleasePackage, 'path'>;
    try {
      manifest = JSON.parse(await readFile(join(directory, 'dot-server.json'), 'utf8')) as typeof manifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw new MailError('storage', '无法读取 Dot 安装包清单。');
    }
    const file = await stat(archive).catch(() => undefined);
    if (!manifest || manifest.version !== app.getVersion() || !releaseVersion.test(manifest.version) ||
        !/^[a-f\d]{64}$/.test(manifest.sha256) || !file?.isFile() || manifest.size !== file.size) {
      throw new MailError('storage', 'Dot 安装包清单与当前版本不匹配。');
    }
    return { ...manifest, path: archive };
  }

  private async operate(target: DotRemoteTarget, command: RemoteCommand, release?: ReleasePackage): Promise<DotRemoteStatus> {
    if (this.busy) throw new MailError('invalid', '已有 Dot 服务器操作正在进行。');
    this.busy = true;
    try {
      if (release) {
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(release.path)) digest.update(chunk);
        if (digest.digest('hex') !== release.sha256) throw new MailError('storage', 'Dot 安装包校验失败。');
      }
      const openSsh = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'OpenSSH');
      let keys: string;
      try {
        ({ stdout: keys } = await exec(join(openSsh, 'ssh-keyscan.exe'),
          ['-T', '5', '-t', 'ed25519', '-p', String(target.port), target.host],
          { windowsHide: true, timeout: 15000, maxBuffer: 32768 }));
      } catch {
        throw new MailError('network', '无法读取服务器 SSH 主机密钥。请检查地址、端口和本机 OpenSSH 客户端。');
      }
      const publicKey = keys.split(/\r?\n/).map((line) => line.trim().split(/\s+/))
        .find(([, kind, value]) => kind === 'ssh-ed25519' && /^[A-Za-z\d+/]+={0,2}$/.test(value ?? '') &&
          'SHA256:' + createHash('sha256').update(Buffer.from(value, 'base64')).digest('base64').replace(/=+$/, '') === target.fingerprint)?.[2];
      if (!publicKey) throw new MailError('auth', '服务器身份与输入的 SSH 指纹不一致。');

      const temp = await mkdtemp(join(tmpdir(), 'mailmanager-dot-'));
      const knownHosts = join(temp, 'known_hosts');
      try {
        const name = target.port === 22 ? target.host : `[${target.host}]:${target.port}`;
        await writeFile(knownHosts, `${name} ssh-ed25519 ${publicKey}\n`, { flag: 'wx' });
        const args = [
          '-F', 'none', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
          '-o', `UserKnownHostsFile="${knownHosts.replaceAll('\\', '/')}"`, '-o', 'GlobalKnownHostsFile=none',
          '-o', 'HostKeyAlgorithms=ssh-ed25519', '-o', 'UpdateHostKeys=no', '-o', 'CheckHostIP=no',
          '-o', 'ForwardAgent=no', '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=8',
          '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=3',
          '-p', String(target.port), '-l', target.username,
        ];
        if (target.keyFile) args.push('-o', 'IdentitiesOnly=yes', '-i', target.keyFile);
        args.push(target.host, 'mailmanager-dot', command);
        if (release) args.push(release.version, release.sha256, String(release.size));
        return this.parseResponse(await this.runSsh(join(openSsh, 'ssh.exe'), args, release));
      } finally {
        await unlink(knownHosts).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
        await rmdir(temp);
      }
    } finally {
      this.busy = false;
    }
  }

  private async runSsh(executable: string, args: string[], release?: ReleasePackage): Promise<string> {
    const input = release ? await open(release.path, 'r') : undefined;
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(executable, args, {
          stdio: [input?.fd ?? 'ignore', 'pipe', 'ignore'], windowsHide: true,
          signal: AbortSignal.timeout(release ? 180000 : 45000),
        });
        let output = '';
        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', (content: string) => {
          output += content;
          if (output.length > 16384) child.kill();
        });
        child.once('error', reject);
        child.once('close', (code) => {
          if (code === 0 && output.length <= 16384) resolve(output);
          else reject(new Error('Dot remote command failed.'));
        });
      });
    } catch {
      throw new MailError('auth', 'SSH 操作未完成。请检查维护公钥授权、受限管理程序和服务状态。');
    } finally {
      await input?.close();
    }
  }

  private parseResponse(text: string): DotRemoteStatus {
    let response: Partial<DotRemoteStatus> & { protocol?: unknown; ok?: unknown; error?: unknown };
    try {
      response = JSON.parse(text.trim()) as typeof response;
    } catch {
      throw new MailError('auth', '服务器尚未为此 SSH 密钥开放 MailManager 服务权限。');
    }
    if (!response || response.protocol !== protocol) throw new MailError('auth', '服务器未通过 MailManager 安装授权校验。');
    if (response.ok !== true) {
      if (response.error === 'checksum') throw new MailError('invalid', '服务器收到的 Dot 安装包校验失败。');
      if (response.error === 'configuration') throw new MailError('config', '请检查服务端 Node.js、systemd 和 Dot 配置。');
      if (response.error === 'start') throw new MailError('network', 'Dot 服务未能启动。请检查服务端运行状态。');
      if (response.error === 'version') throw new MailError('invalid', '服务器已安装更新版本的 Dot 服务。');
      throw new MailError('network', '服务器未完成 Dot 服务操作，请刷新状态后重试。');
    }
    if ((response.version !== null && (typeof response.version !== 'string' || !releaseVersion.test(response.version))) ||
        (response.service !== 'missing' && response.service !== 'active' && response.service !== 'inactive' && response.service !== 'failed') ||
        typeof response.configured !== 'boolean') {
      throw new MailError('network', '服务器返回的 Dot 服务状态无效。');
    }
    return { version: response.version, service: response.service, configured: response.configured };
  }
}
