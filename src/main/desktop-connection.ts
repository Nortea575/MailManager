import { createInterface } from 'node:readline';
import type { MailTheme } from '../shared/mail';
import type { NativePlatform } from './platform';

interface PendingCall {
  resolve(value: unknown): void;
  reject(error: Error): void;
}

export class DesktopConnection implements NativePlatform {
  private readonly input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 0;
  private closed = false;

  listen(
    invoke: (method: string, args: unknown[]) => Promise<unknown>,
    onWake: () => void,
    onClose: () => Promise<void>,
  ): void {
    this.input.on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;
      if (typeof message.nativeId === 'number') {
        const call = this.pending.get(message.nativeId);
        if (!call) return;
        this.pending.delete(message.nativeId);
        if (typeof message.error === 'string') call.reject(new Error(message.error));
        else call.resolve(message.result);
        return;
      }
      if (message.event === 'system:resume') {
        onWake();
        return;
      }
      const { id, method, args } = message;
      if (!Number.isSafeInteger(id) || typeof method !== 'string' || !Array.isArray(args)) return;
      void invoke(method, args).then(
        (result) => this.send({ id, result }),
        () => this.send({ id, error: '无法连接本地邮件服务。' }),
      );
    });
    this.input.once('close', () => {
      this.closed = true;
      for (const call of this.pending.values()) call.reject(new Error('MailManager window has closed.'));
      this.pending.clear();
      void onClose().then(() => process.exit(0), () => process.exit(1));
    });
  }

  notify(event: string, payload: unknown): void {
    this.send({ event, payload });
  }

  openExternal(url: string): Promise<void> { return this.call('openExternal', url); }
  chooseAttachments(): Promise<string[]> { return this.call('chooseAttachments'); }
  chooseAttachmentDestination(name: string): Promise<string | null> { return this.call('chooseAttachmentDestination', name); }
  setTheme(theme: MailTheme): Promise<void> { return this.call('setTheme', theme); }
  setCloseToTray(enabled: boolean): Promise<void> { return this.call('setCloseToTray', enabled); }
  installUpdate(path: string): Promise<void> { return this.call('installUpdate', path); }

  async protect(bytes: Buffer): Promise<Buffer> {
    return Buffer.from(await this.call<string>('protect', bytes.toString('base64')), 'base64');
  }

  async unprotect(bytes: Buffer): Promise<Buffer> {
    return Buffer.from(await this.call<string>('unprotect', bytes.toString('base64')), 'base64');
  }

  private call<T>(method: string, ...args: unknown[]): Promise<T> {
    if (this.closed) return Promise.reject(new Error('MailManager window has closed.'));
    const nativeId = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(nativeId, { resolve: value => resolve(value as T), reject });
      this.send({ nativeId, method, args });
    });
  }

  private send(message: object): void {
    if (!this.closed) process.stdout.write(JSON.stringify(message) + '\n');
  }
}
