import type { MailClient } from './mail-client';
import type { Workspace } from './workspace';

const checkInterval = 5 * 60_000;
const maxConcurrentAccounts = 3;

export class InboxSync {
  private timer: NodeJS.Timeout | undefined;
  private current: Promise<void> | undefined;
  private checkPending = false;

  constructor(
    private readonly workspace: Workspace,
    private readonly mailClient: MailClient,
    private readonly notify: (id: string) => void,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.check(), checkInterval);
    this.timer.unref();
    void this.check();
  }

  check(): Promise<void> {
    if (!this.timer) return Promise.resolve();
    if (this.current) {
      this.checkPending = true;
      return this.current;
    }
    this.current = this.run().finally(() => { this.current = undefined; });
    return this.current;
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    this.checkPending = false;
    await this.current;
  }

  private async run(): Promise<void> {
    do {
      this.checkPending = false;
      const accounts = this.workspace.getAccounts().values();
      const worker = async () => {
        for (const { id } of accounts) {
          if (!this.timer) return;
          try {
            await this.mailClient.syncInbox(id);
          } catch {
            // Account failures are recorded by the client. Keep the other workers running.
            console.error('后台收件箱同步遇到本地错误。');
          }
          if (this.timer) this.notify(id);
        }
      };
      await Promise.all(Array.from({ length: maxConcurrentAccounts }, worker));
    } while (this.timer && this.checkPending);
  }
}
