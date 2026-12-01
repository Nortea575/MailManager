import type { DotMailbox } from '../shared/dot';
import { inboxFolder } from '../shared/mail';
import type { MailFolder, MailSearchFilters, MailSummary, SearchCoverage } from '../shared/mail';
import { MailError } from '../main/adapter';
import { publicMailbox } from './input';
import { createDotReader, type providerOAuthSettings } from './providers';
import type { DotStore, StoredGrant } from './store';

type Reader = ReturnType<typeof createDotReader>;

export class DotMail {
  private readonly accountWork = new Map<string, Promise<void>>();

  constructor(readonly store: DotStore, private readonly settings: ReturnType<typeof providerOAuthSettings>) {}

  accounts(): DotMailbox[] {
    return this.store.mailboxes();
  }

  async search(
    accountIds: string[], filters: MailSearchFilters, folderId: string | null, limit: number,
  ): Promise<{ messages: MailSummary[]; coverage: SearchCoverage[] }> {
    const results = await Promise.all(accountIds.map((id) => this.serial(id, async () => {
      try {
        const saved = this.requireGrant(id);
        const reader = this.reader(saved);
        const folder: MailFolder | null = folderId === inboxFolder.id ? inboxFolder
          : folderId ? (await reader.listFolders()).find((entry) => entry.id === folderId) ?? null : null;
        if (folderId && !folder) throw new MailError('missing', 'Folder unavailable.');
        const { messages, ...coverage } = await reader.search(filters, folder, limit);
        this.requireCurrent(saved);
        return {
          revision: saved.revision,
          messages: messages.map((message) => ({ ...message, accountId: id })),
          coverage: { accountId: id, ...coverage, error: coverage.error ? 'Part of this mailbox could not be checked.' : undefined },
        };
      } catch (error) {
        return {
          messages: [],
          coverage: { accountId: id, checkedFolders: [], notCheckedFolders: [folderId ?? 'mailbox'],
            limited: false, error: this.accessIssue(error, id) },
        };
      }
    })));
    const current = results.map((result) => {
      const { accountId } = result.coverage;
      if (!result.revision || this.store.hasGrant(accountId, result.revision)) return result;
      return {
        messages: [],
        coverage: {
          accountId, checkedFolders: [], notCheckedFolders: [folderId ?? 'mailbox'],
          limited: false, error: 'Mailbox access changed during the search.',
        },
      };
    });
    return {
      messages: current.flatMap(({ messages }) => messages).sort((left, right) => right.receivedAt.localeCompare(left.receivedAt)),
      coverage: current.map(({ coverage }) => coverage),
    };
  }

  async read(accountId: string, folderId: string, messageId: string) {
    return this.serial(accountId, async () => {
      const saved = this.requireGrant(accountId);
      try {
        const { text, attachments, recipients } = await this.reader(saved).readMessage(messageId, folderId);
        this.requireCurrent(saved);
        return {
          accountId, folderId, messageId,
          account: publicMailbox(saved.grant),
          text: text.slice(0, 40_000),
          truncated: text.length > 40_000,
          recipients: recipients.slice(0, 100),
          attachments: attachments.slice(0, 100).map(({ name, contentType, size }) => ({ name, contentType, size })),
          contentIsUntrusted: true,
        };
      } catch (error) {
        throw new MailError('network', this.accessIssue(error, accountId));
      }
    });
  }

  private reader({ grant, revision }: StoredGrant): Reader {
    const settings = grant.kind === 'oauth' ? this.settings[grant.provider] : undefined;
    return createDotReader(grant, settings, (replacement) => {
      if (grant.kind === 'oauth') this.store.rotate(grant, revision, replacement);
    });
  }

  private requireGrant(id: string): StoredGrant {
    const saved = this.store.grant(id);
    if (!saved) throw new MailError('missing', 'Mailbox unavailable.');
    return saved;
  }

  private requireCurrent({ grant, revision }: StoredGrant): void {
    if (!this.store.hasGrant(grant.id, revision)) throw new MailError('missing', 'Mailbox unavailable.');
  }

  private accessIssue(error: unknown, id: string): string {
    if (!this.store.hasGrant(id)) return 'Mailbox is outside the shared scope.';
    if (error instanceof MailError && error.code === 'auth') return 'Mailbox authorization needs attention.';
    if (error instanceof MailError && error.code === 'missing') return 'Mailbox content could not be found or was changed.';
    return 'Mailbox could not be accessed.';
  }

  private serial<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const result = (this.accountWork.get(id) ?? Promise.resolve()).then(operation);
    const finished = result.then(() => undefined, () => undefined);
    this.accountWork.set(id, finished);
    void finished.then(() => {
      if (this.accountWork.get(id) === finished) this.accountWork.delete(id);
    });
    return result;
  }
}
