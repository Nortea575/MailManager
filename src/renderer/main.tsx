import {
  ArchiveBoxIcon,
  ArrowBendUpLeftIcon,
  ArrowsClockwiseIcon,
  ArrowLeftIcon,
  CaretDownIcon,
  CaretRightIcon,
  EnvelopeSimpleOpenIcon,
  FunnelSimpleIcon,
  FileTextIcon,
  FolderSimpleIcon,
  GlobeSimpleIcon,
  ListIcon,
  MagnifyingGlassIcon,
  PaperPlaneTiltIcon,
  PaperclipIcon,
  PencilSimpleIcon,
  PlusIcon,
  GearSixIcon,
  StackIcon,
  TrayIcon,
  TrashIcon,
  WarningOctagonIcon,
  XIcon,
} from '@phosphor-icons/react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { inboxDays, inboxFolder, inboxFolderId, inboxLimit, searchLimit } from '../shared/mail';
import type {
  MailAccount, MailBridge, MailDetail, MailFolder, MailSearchInput, MailSearchResult, MailSummary, MailTheme, OAuthProviderId, WorkspaceState,
} from '../shared/mail';
import { AccountDialog } from './account-dialog';
import { ComposeDialog } from './compose-dialog';
import { accounts, messages } from './examples';
import type { AccountId, FolderId, Message } from './examples';
import { AccountStatus, accountStatuses, mailConnectionIssue, mailError, mailRequest, ProviderMark, providers } from './mail-ui';
import { MessageActions } from './message-actions';
import type { MessageAction } from './message-actions';
import { PreferencesDialog } from './preferences-dialog';
import { RealMessage } from './real-message';
import { SearchCoveragePanel } from './search-coverage';
import './styles.css';

declare global {
  interface Window {
    mailManager: MailBridge;
  }
}

const folders = {
  inbox: { name: '收件箱', Icon: TrayIcon },
  archived: { name: '已归档', Icon: ArchiveBoxIcon },
  sent: { name: '已发送', Icon: PaperPlaneTiltIcon },
};

const folderIcons = {
  inbox: TrayIcon,
  archive: ArchiveBoxIcon,
  sent: PaperPlaneTiltIcon,
  drafts: FileTextIcon,
  all: StackIcon,
  junk: WarningOctagonIcon,
  trash: TrashIcon,
  custom: FolderSimpleIcon,
};

const accountIds = Object.keys(accounts) as AccountId[];
const folderIds = Object.keys(folders) as FolderId[];
const detailBreakpoint = '(max-width: 1099px)';
const sampleDay = messages[0].sentAt.slice(0, 10);
const shortTime = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const shortDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
});
const fullDate = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: 'long',
  day: 'numeric',
});
const dayKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

type LocalMessages = { scope: string | null; folderId: string; rows: MailSummary[]; loading: boolean; error: string };
type AccountFolders = { items: MailFolder[]; loading: boolean; error: string };
type OnlineSearch = {
  id: number;
  input: MailSearchInput;
} & ({ state: 'loading' } | { state: 'failed'; error: string } | { state: 'ready'; result: MailSearchResult });
type ReadFilter = 'all' | 'unread' | 'read';
type SearchField = 'all' | 'sender' | 'subject';
type Row = {
  key: string;
  sender: string;
  address: string;
  subject: string;
  receivedAt: string;
  unread: boolean;
  preview?: string;
  hasAttachments: boolean;
  source: { name: string; provider: string; email?: string };
  folder: string;
  message: Message | MailSummary;
};

function messageKey(message: MailSummary) {
  return JSON.stringify([message.accountId, message.folderId, message.id]);
}

function localSearchBoundary(value: string, nextDay = false) {
  const boundary = new Date(value + 'T00:00:00+08:00');
  if (nextDay) boundary.setUTCDate(boundary.getUTCDate() + 1);
  return boundary.toISOString();
}

function AccountMark({ account }: { account: AccountId }) {
  return (
    <span className={account === 'netease' ? 'account-mark account-mark-number' : 'account-mark'} aria-hidden="true">
      {accounts[account].mark}
    </span>
  );
}

function EmptyState({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="empty-state">
      <p className="empty-title">{title}</p>
      {children && <p className="empty-description">{children}</p>}
      {action}
    </div>
  );
}

function App() {
  const [workspace, setWorkspace] = useState<WorkspaceState | null>(null);
  const [loadingError, setLoadingError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingError, setSavingError] = useState(false);
  const [account, setAccount] = useState<string | null>(null);
  const [folder, setFolder] = useState<FolderId>('inbox');
  const [realFolderId, setRealFolderId] = useState(inboxFolderId);
  const [accountFolders, setAccountFolders] = useState<Record<string, AccountFolders>>({});
  const [restrictFolder, setRestrictFolder] = useState(false);
  const [online, setOnline] = useState<OnlineSearch | null>(null);
  const searchId = useRef(0);
  const folderRequests = useRef(new Map<string, Promise<void>>());
  const [query, setQuery] = useState('');
  const [readFilter, setReadFilter] = useState<ReadFilter>('all');
  const [searchField, setSearchField] = useState<SearchField>('all');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const [mobileDetail, setMobileDetail] = useState(false);
  const [compactLayout, setCompactLayout] = useState(() => window.matchMedia(detailBreakpoint).matches);
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountDialog, setAccountDialog] = useState<'providers' | 'accounts' | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [theme, setTheme] = useState<MailTheme>('dark');
  const themeChanged = useRef(false);
  const [compose, setCompose] = useState<{ reply?: MailDetail } | null>(null);
  const [notice, setNotice] = useState('');
  const [inbox, setInbox] = useState<LocalMessages | null>(null);
  const [inboxRefresh, setInboxRefresh] = useState(0);
  const [detailRefresh, setDetailRefresh] = useState(0);
  const [detail, setDetail] = useState<{ key: string; value?: MailDetail; error?: string } | null>(null);
  const [syncing, setSyncing] = useState<{ accountId: string; folderId: string }[]>([]);
  const inFlightSyncs = useRef(new Set<string>());
  const searchRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const selectedRowRef = useRef<HTMLButtonElement>(null);
  const detailRef = useRef<HTMLHeadingElement>(null);

  const previewEnabled = workspace?.previewEnabled ?? null;
  const realAccounts = new Map(workspace?.accounts.map((item) => [item.id, item]));
  const hasRealAccounts = previewEnabled === false && realAccounts.size > 0;
  const syncTargets = previewEnabled === false && workspace ? workspace.accounts.filter(({ id }) => account === null || account === id) : [];
  const currentInbox = inbox?.scope === account && inbox.folderId === realFolderId ? inbox : null;
  const visiblePreview = previewEnabled ? messages.filter((message) => account === null || message.account === account) : [];
  const today = dayKey.format(new Date());
  const activeAccount = account === null ? undefined : realAccounts.get(account);
  const currentFolders = activeAccount ? accountFolders[activeAccount.id] : undefined;
  const visibleFolders = currentFolders?.items.length ? currentFolders.items : [inboxFolder];
  const currentFolderMeta = visibleFolders.find(({ id }) => id === realFolderId);
  const currentFolder = previewEnabled ? folders[folder].name : currentFolderMeta?.name ?? realFolderId;
  const accountScope = previewEnabled
    ? account === null ? accountIds.length + ' 个示例账号' : accounts[account as AccountId].name
    : activeAccount?.name ?? (realAccounts.size + ' 个邮箱账号');
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const searched = !!(terms.length || startDate || endDate);
  const onlineFolderId = activeAccount && realFolderId !== inboxFolderId && restrictFolder ? realFolderId : null;
  const onlineResults = online?.state === 'ready' ? online.result : undefined;
  const displayMessages = online ? onlineResults?.messages ?? [] : currentInbox?.rows ?? [];
  const scopedRows: Row[] = previewEnabled ? visiblePreview.filter((message) => message.folder === folder).map((message) => ({
    key: message.id, sender: message.sender.name, address: message.sender.address, subject: message.subject,
    receivedAt: message.sentAt, unread: message.unread, preview: message.preview, hasAttachments: !!message.attachment,
    source: accounts[message.account], folder: currentFolder, message,
  })) : displayMessages.flatMap((message) => {
    const source = realAccounts.get(message.accountId);
    if (!source) return [];
    return [{
      key: messageKey(message),
      sender: message.sender.name || message.sender.address || '未知发件人',
      address: message.sender.address,
      subject: message.subject || '（无主题）',
      receivedAt: message.receivedAt,
      unread: message.unread,
      preview: message.preview,
      hasAttachments: message.hasAttachments,
      source: { name: source.name, provider: providers[source.provider].name, email: source.email },
      folder: message.folderId === inboxFolderId ? inboxFolder.name : message.folder,
      message,
    }];
  });
  const matches = scopedRows.filter((row) => {
    if (online) return true;
    let searchable = row.sender + ' ' + row.address + ' ' + row.subject;
    if ('account' in row.message) {
      searchable += ' ' + [row.source.name, row.source.provider, row.preview, ...row.message.body, ...(row.message.items ?? []), row.message.signoff].join(' ');
    } else if (searchField === 'sender') {
      searchable = row.sender + ' ' + row.address;
    } else if (searchField === 'subject') {
      searchable = row.subject;
    }
    if (!terms.every((term) => searchable.toLowerCase().includes(term))) return false;
    if (!startDate && !endDate) return true;
    const receivedDay = dayKey.format(new Date(row.receivedAt));
    return (!startDate || receivedDay >= startDate) && (!endDate || receivedDay <= endDate);
  });
  const unreadCount = matches.filter((row) => row.unread).length;
  const rows = online ? matches : matches.filter((row) => readFilter === 'all' || row.unread === (readFilter === 'unread'));
  const selected = rows.find((row) => row.key === selectedId) ?? rows[0];
  const selectedMessage = selected && 'accountId' in selected.message ? selected.message : undefined;
  const liveSelection = !compactLayout || mobileDetail ? selectedMessage : undefined;
  const detailKey = liveSelection ? selected.key : undefined;
  const detailAccountId = liveSelection?.accountId;
  const detailMessageId = liveSelection?.id;
  const detailFolderId = liveSelection?.folderId;
  const detailState = detail?.key === detailKey ? detail : null;
  const liveDetail = detailState?.value;
  const detailFolders = detailAccountId ? accountFolders[detailAccountId] : undefined;
  const detailSource = detailFolders?.items.find(({ id }) => id === detailFolderId)
    ?? (detailFolderId === inboxFolderId ? inboxFolder : undefined);
  const selectedSource = selectedMessage
    ? accountFolders[selectedMessage.accountId]?.items.find(({ id }) => id === selectedMessage.folderId)
    : undefined;
  const CurrentFolderIcon = previewEnabled ? folders[folder].Icon
    : folderIcons[selectedSource?.kind ?? (selectedMessage?.folderId === inboxFolderId ? 'inbox' : 'custom')];
  const compactReaderOpen = mobileDetail && selected !== undefined;
  const inboxUnreadCount = previewEnabled ? visiblePreview.filter((message) => message.folder === 'inbox' && message.unread).length
    : (currentInbox?.rows ?? []).filter((row) => row.unread && row.folderId === inboxFolderId).length;
  const syncBusy = syncing.some((item) => item.folderId === realFolderId && syncTargets.some(({ id }) => id === item.accountId));
  const syncName = realFolderId === inboxFolderId ? '同步收件箱' : '同步文件夹';
  const unavailable = syncTargets.filter((item) => item.status !== 'ready' || item.syncError);
  const notChecked = syncTargets.filter((item) => realFolderId === inboxFolderId && !item.lastSyncAt && !unavailable.includes(item)
    && !syncing.some((request) => request.accountId === item.id && request.folderId === inboxFolderId));
  const emptyAccountAction = <button type="button" className="primary-button" onClick={() => setAccountDialog('providers')}>
    <PlusIcon size={16} aria-hidden="true" />添加账号
  </button>;

  const loadWorkspace = useCallback(async () => {
    setLoadingError(false);
    try {
      const loaded = await window.mailManager.getWorkspace();
      setWorkspace(loaded);
      if (!themeChanged.current) setTheme(loaded.theme);
    } catch {
      setLoadingError(true);
    }
  }, []);

  const recordConnectionIssue = useCallback((id: string, cause: unknown) => {
    const issue = mailConnectionIssue(cause);
    if (issue) setWorkspace((current) => current && { ...current, accounts: current.accounts.map((item) => item.id === id ? { ...item, ...issue } : item) });
  }, []);

  const loadFolders = useCallback((id: string) => {
    if (folderRequests.current.has(id)) return;
    setAccountFolders((current) => ({ ...current, [id]: {
      items: current[id]?.items ?? [], loading: true, error: '',
    } }));
    const request = mailRequest(window.mailManager.getFolders(id)).then((items) => {
      setAccountFolders((current) => ({ ...current, [id]: { items, loading: false, error: '' } }));
    }, (cause: unknown) => {
      recordConnectionIssue(id, cause);
      setAccountFolders((current) => ({ ...current, [id]: {
        items: current[id]?.items ?? [], loading: false, error: mailError(cause, '无法读取文件夹。'),
      } }));
    }).finally(() => { folderRequests.current.delete(id); });
    folderRequests.current.set(id, request);
  }, [recordConnectionIssue]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (!previewEnabled && activeAccount && !currentFolders) loadFolders(activeAccount.id);
    if (detailAccountId && !detailFolders) loadFolders(detailAccountId);
  }, [previewEnabled, activeAccount, currentFolders, detailAccountId, detailFolders, loadFolders]);

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || accountDialog || compose || preferencesOpen || document.querySelector('dialog[open]')) return;
      if ((previewEnabled || hasRealAccounts) && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [previewEnabled, hasRealAccounts, accountDialog, compose, preferencesOpen]);

  useEffect(() => {
    const query = window.matchMedia(detailBreakpoint);
    const resize = (event: MediaQueryListEvent) => setCompactLayout(event.matches);
    query.addEventListener('change', resize);
    return () => query.removeEventListener('change', resize);
  }, []);

  useEffect(() => {
    if (mobileDetail && compactLayout) detailRef.current?.focus();
  }, [mobileDetail, compactLayout, selected?.key, liveDetail]);

  useEffect(() => {
    if (menuOpen) navigationRef.current?.querySelector<HTMLButtonElement>('[aria-current]')?.focus();
  }, [menuOpen]);

  useEffect(() => {
    if (!hasRealAccounts) {
      setInbox(null);
      return;
    }
    let current = true;
    setInbox((loaded) => ({
      scope: account,
      folderId: realFolderId,
      rows: loaded?.scope === account && loaded.folderId === realFolderId ? loaded.rows : [],
      loading: true,
      error: '',
    }));
    void mailRequest(window.mailManager.getMessages(account, realFolderId)).then((items) => {
      if (current) setInbox({ scope: account, folderId: realFolderId, rows: items, loading: false, error: '' });
    }, (cause: unknown) => {
      if (current) setInbox((loaded) => ({ scope: account, folderId: realFolderId, rows: loaded?.rows ?? [], loading: false, error: mailError(cause, '无法读取已同步的邮件。') }));
    });
    return () => { current = false; };
  }, [hasRealAccounts, account, realFolderId, inboxRefresh]);

  useEffect(() => {
    if (!detailKey || !detailAccountId || !detailMessageId || !detailFolderId) {
      setDetail(null);
      return;
    }
    let current = true;
    setDetail(null);
    void mailRequest(window.mailManager.getMessage(detailAccountId, detailMessageId, detailFolderId)).then((value) => {
      if (current) setDetail({ key: detailKey, value });
    }, (cause: unknown) => {
      recordConnectionIssue(detailAccountId, cause);
      if (current) setDetail({ key: detailKey, error: mailError(cause, '无法打开这封邮件。') });
    });
    return () => { current = false; };
  }, [detailKey, detailAccountId, detailMessageId, detailFolderId, detailRefresh, recordConnectionIssue]);

  function resetList() {
    setSelectedId('');
    setMobileDetail(false);
    listRef.current?.scrollTo(0, 0);
  }

  function showLocalResults() {
    setOnline(null);
    setNotice('');
    resetList();
  }

  function closeMenu() {
    setMenuOpen(false);
    menuRef.current?.focus();
  }

  function chooseFolder(nextFolder: FolderId) {
    setFolder(nextFolder);
    resetList();
    if (menuOpen) closeMenu();
  }

  function chooseAccount(nextAccount: string | null) {
    setAccount(nextAccount);
    setRealFolderId(inboxFolderId);
    setRestrictFolder(false);
    showLocalResults();
    if (menuOpen) closeMenu();
  }

  function chooseRealFolder(nextFolder: MailFolder) {
    setRealFolderId(nextFolder.id);
    setRestrictFolder(false);
    showLocalResults();
    if (menuOpen) closeMenu();
    if (activeAccount && nextFolder.id !== realFolderId) void syncAccount(activeAccount, nextFolder.id);
  }

  function changeQuery(nextQuery: string) {
    setQuery(nextQuery);
    showLocalResults();
  }

  function chooseReadFilter(nextReadFilter: ReadFilter) {
    setReadFilter(nextReadFilter);
    showLocalResults();
  }

  function clearSearch() {
    changeQuery('');
    setStartDate('');
    setEndDate('');
    searchRef.current?.focus();
  }

  async function searchMailbox() {
    const value = query.trim();
    const id = ++searchId.current;
    const input: MailSearchInput = {
      accountId: account, folderId: onlineFolderId, read: readFilter,
      ...(value && { [searchField === 'all' ? 'keyword' : searchField]: value }),
      since: startDate ? localSearchBoundary(startDate) : undefined,
      before: endDate ? localSearchBoundary(endDate, true) : undefined,
    };
    setNotice('');
    resetList();
    if (startDate && endDate && startDate > endDate) {
      setOnline({ id, input, state: 'failed', error: '结束日期应晚于或等于开始日期。' });
      return;
    }
    setOnline({ id, input, state: 'loading' });
    try {
      const result = await mailRequest(window.mailManager.searchMail(input));
      setOnline((current) => current?.id === id ? { id, input, state: 'ready', result } : current);
    } catch (cause) {
      const error = mailError(cause, '无法搜索邮箱，请重试。');
      setOnline((current) => current?.id === id ? { id, input, state: 'failed', error } : current);
    }
  }

  async function changePreview(enabled: boolean) {
    setSaving(true);
    setSavingError(false);
    try {
      await window.mailManager.setPreviewEnabled(enabled);
      setWorkspace((current) => current && { ...current, previewEnabled: enabled });
      setAccount(null);
      setFolder('inbox');
      setRealFolderId(inboxFolderId);
      setRestrictFolder(false);
      setQuery('');
      setReadFilter('all');
      setSearchField('all');
      setStartDate('');
      setEndDate('');
      setFiltersOpen(false);
      setMenuOpen(false);
      showLocalResults();
    } catch {
      setSavingError(true);
    } finally {
      setSaving(false);
    }
  }

  function openMessage(row: Row) {
    setSelectedId(row.key);
    setMobileDetail(true);
  }

  function returnToList() {
    setMobileDetail(false);
    requestAnimationFrame(() => selectedRowRef.current?.focus());
  }

  async function syncAccount(item: MailAccount, folderId = inboxFolderId) {
    const key = JSON.stringify([item.id, folderId]);
    if (inFlightSyncs.current.has(key)) return;
    inFlightSyncs.current.add(key);
    setSyncing((current) => [...current, { accountId: item.id, folderId }]);
    setNotice('');
    try {
      const result = await window.mailManager.syncAccount(item.id, folderId);
      let updated: MailAccount | undefined;
      if (result.ok) {
        updated = result.value;
      } else {
        const current = await window.mailManager.getWorkspace();
        const stored = current.accounts.find(({ id }) => id === item.id);
        if (stored) updated = { ...stored, status: result.code === 'auth' ? 'reauthorize' : 'offline', syncError: result.error };
      }
      if (updated) updateSyncStatus(updated);
      loadFolders(item.id);
    } catch (cause) {
      updateSyncStatus({ ...item, status: 'offline', syncError: mailError(cause, '无法同步文件夹，请重试。') });
    } finally {
      inFlightSyncs.current.delete(key);
      setSyncing((current) => current.filter((request) => request.accountId !== item.id || request.folderId !== folderId));
      setInboxRefresh((current) => current + 1);
    }
  }

  function updateSyncStatus(item: MailAccount) {
    setWorkspace((current) => current && { ...current, accounts: current.accounts.map((existing) => existing.id === item.id
      ? { ...existing, status: item.status, lastSyncAt: item.lastSyncAt, syncError: item.syncError } : existing) });
  }

  function updateAccount(item: MailAccount) {
    setWorkspace((current) => {
      if (!current) return current;
      const exists = current.accounts.some(({ id }) => id === item.id);
      return { ...current, accounts: exists ? current.accounts.map((existing) => existing.id === item.id ? item : existing) : [...current.accounts, item] };
    });
  }

  function connectAccount(item: MailAccount, selectAccount: boolean) {
    updateAccount(item);
    setAccountDialog(null);
    if (selectAccount) chooseAccount(item.id);
    void syncAccount(item);
  }

  function removeAccount(id: string) {
    setWorkspace((current) => current && { ...current, accounts: current.accounts.filter((item) => item.id !== id) });
    if (account === id) chooseAccount(null);
    else {
      showLocalResults();
      setInboxRefresh((current) => current + 1);
    }
    setAccountDialog(null);
  }

  function configureOAuth(provider: OAuthProviderId) {
    setWorkspace((current) => current && { ...current, oauthConfigured: { ...current.oauthConfigured, [provider]: true } });
  }

  function changeTheme(next: MailTheme) {
    themeChanged.current = true;
    setTheme(next);
  }

  function closePreferences() {
    setPreferencesOpen(false);
    requestAnimationFrame(() => settingsRef.current?.focus());
  }

  function applyMessageAction(action: MessageAction, message: MailSummary, target?: MailFolder) {
    const key = messageKey(message);
    const staysInFolder = action === 'read' || (action === 'archive'
      && realAccounts.get(message.accountId)?.provider === 'gmail' && message.folderId !== inboxFolderId);
    const changeRows = (items: MailSummary[], filter: ReadFilter = 'all') => {
      if (!staysInFolder || (action === 'read' && filter !== 'all' && !message.unread !== (filter === 'unread'))) {
        return items.filter((item) => messageKey(item) !== key);
      }
      if (action === 'read') {
        return items.map((item) => messageKey(item) === key ? { ...item, unread: !message.unread } : item);
      }
      return items;
    };
    setInbox((current) => current && { ...current, rows: changeRows(current.rows) });
    setOnline((current) => current?.state === 'ready'
      ? { ...current, result: { ...current.result, messages: changeRows(current.result.messages, current.input.read) } }
      : current);
    setInboxRefresh((current) => current + 1);
    if (!staysInFolder || (action === 'read' && readFilter !== 'all')) {
      resetList();
      setNotice(action === 'archive' ? '邮件已归档。' : action === 'move' ? `邮件已移动到 ${target?.name}。`
        : message.unread ? '邮件已标为已读。' : '邮件已标为未读。');
    }
  }

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand">
          {previewEnabled !== null && (
            <button type="button" className="menu-button icon-button" aria-label="邮箱导航" aria-expanded={menuOpen}
              aria-controls="navigation" ref={menuRef} onClick={() => setMenuOpen(!menuOpen)}>
              {menuOpen ? <XIcon aria-hidden="true" /> : <ListIcon aria-hidden="true" />}
            </button>
          )}
          <EnvelopeSimpleOpenIcon size={22} className="brand-mark" aria-hidden="true" />
          <span>MailManager</span>
        </div>
        <div className="search-field" role="search">
          <MagnifyingGlassIcon size={16} aria-hidden="true" />
          <input ref={searchRef} type="search" aria-label="搜索邮件" placeholder="搜索邮件" value={query}
            disabled={!previewEnabled && !hasRealAccounts} onChange={(event) => changeQuery(event.currentTarget.value)}
            onKeyDown={(event) => { if (event.key === 'Escape') clearSearch(); }} />
          {query ? (
            <button className="icon-button clear-search" type="button" aria-label="清除搜索" onClick={clearSearch}>
              <XIcon size={15} aria-hidden="true" />
            </button>
          ) : <kbd aria-hidden="true">Ctrl K</kbd>}
        </div>
        <div className="title-actions">
          <button type="button" className="preview-switch" role="switch" aria-checked={previewEnabled === true}
            disabled={previewEnabled === null || saving} aria-busy={saving || undefined}
            onClick={() => void changePreview(!previewEnabled)}>
            <span className="switch-track" aria-hidden="true"><span /></span>
            示例数据
          </button>
          <button type="button" className="icon-button settings-button" aria-label="设置" title="设置"
            ref={settingsRef} onClick={() => setPreferencesOpen(true)}>
            <GearSixIcon size={19} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main className="workspace" data-compact-detail={compactReaderOpen} data-menu-open={menuOpen}
        aria-busy={previewEnabled === null && !loadingError}>
        {menuOpen && <button type="button" className="menu-scrim" tabIndex={-1} aria-label="关闭导航" onClick={closeMenu} />}
        <aside ref={navigationRef} id="navigation" className="sidebar" aria-label="邮箱导航" onKeyDown={(event) => {
          if (event.key === 'Escape' && menuOpen) closeMenu();
        }}>
          {previewEnabled !== null && (
            <nav aria-label="邮件视图">
              {!previewEnabled && hasRealAccounts && <button type="button" className="primary-button compose-button" onClick={() => {
                if (menuOpen) closeMenu();
                setCompose({});
              }}><PencilSimpleIcon size={16} aria-hidden="true" />写邮件</button>}
              <div className="nav-group">
                <h2>文件夹</h2>
                {previewEnabled ? folderIds.map((id) => {
                  const { Icon, name } = folders[id];
                  return (
                    <button type="button" className="navigation-row" key={id} aria-current={folder === id ? 'page' : undefined}
                      onClick={() => chooseFolder(id)}>
                      <Icon size={18} aria-hidden="true" />
                      <span className="navigation-name">{name}</span>
                      {id === 'inbox' && inboxUnreadCount > 0 && (
                        <span className="nav-count" aria-label={inboxUnreadCount + ' 封未读'}>{inboxUnreadCount}</span>
                      )}
                    </button>
                  );
                }) : visibleFolders.map((item) => {
                  const Icon = folderIcons[item.kind];
                  return (
                    <button type="button" className="navigation-row" key={item.id} aria-label={item.name}
                      aria-current={realFolderId === item.id ? 'page' : undefined} title={item.name}
                      onClick={() => chooseRealFolder(item)}>
                      <Icon size={18} aria-hidden="true" /><span className="navigation-name">{item.name}</span>
                      {item.kind === 'inbox' && inboxUnreadCount > 0 && <span className="nav-count">{inboxUnreadCount}</span>}
                    </button>
                  );
                })}
                {!previewEnabled && currentFolders?.loading && currentFolders.items.length === 0 &&
                  <p className="sidebar-empty" role="status">正在读取文件夹…</p>}
                {!previewEnabled && currentFolders?.error && activeAccount &&
                  <p className="sidebar-empty folder-error" role="status">{currentFolders.error}{' '}
                    <button className="text-button" type="button" onClick={() => loadFolders(activeAccount.id)}>重试</button>
                  </p>}
              </div>
              <div className="nav-group">
                <div className="nav-heading">
                  <h2>{previewEnabled ? '示例账号' : '邮箱账号'}</h2>
                  {!previewEnabled && hasRealAccounts && <button type="button" className="icon-button manage-button"
                    aria-label="管理账号" title="管理账号" onClick={() => {
                      if (menuOpen) closeMenu();
                      setAccountDialog('accounts');
                    }}><GearSixIcon size={17} aria-hidden="true" /></button>}
                </div>
                {(previewEnabled || hasRealAccounts) && (
                  <button type="button" className="navigation-row" aria-pressed={account === null} onClick={() => chooseAccount(null)}>
                    <StackIcon size={18} aria-hidden="true" /><span className="navigation-name">所有账号</span>
                  </button>
                )}
                {previewEnabled ? accountIds.map((id) => (
                  <button className="account-row" type="button" key={id} aria-pressed={account === id} onClick={() => chooseAccount(id)}>
                    <AccountMark account={id} />
                    <span className="account-name"><span>{accounts[id].name}</span><small>{accounts[id].provider}</small></span>
                  </button>
                )) : workspace?.accounts.map((item) => (
                  <button className="account-row real-account-row" type="button" key={item.id} aria-pressed={account === item.id}
                    title={item.email + ' · ' + accountStatuses[item.status]} onClick={() => chooseAccount(item.id)}>
                    <ProviderMark provider={item.provider} />
                    <span className="account-name"><span>{item.name}</span><small>{item.email}</small></span>
                    <span className="connection-dot" data-status={syncing.some((request) => request.accountId === item.id) ? 'syncing' : item.status}
                      aria-label={syncing.some((request) => request.accountId === item.id) ? '正在同步' : accountStatuses[item.status]} />
                  </button>
                ))}
                {!previewEnabled && !hasRealAccounts && <p className="sidebar-empty">暂无邮箱账号</p>}
              </div>
            </nav>
          )}
        </aside>

        <section className="mail-list" aria-labelledby="list-title">
          <header className="list-header">
            <div className="list-title-row">
              <h1 id="list-title">{online ? '邮箱搜索结果' : searched ? (previewEnabled ? '搜索结果' : '本机搜索结果') : currentFolder}</h1>
              {hasRealAccounts && !online && (
                <button type="button" className="icon-button sync-button" aria-label={syncName}
                  title={syncBusy ? '正在同步' : syncName} disabled={syncBusy} aria-busy={syncBusy || undefined}
                  onClick={() => syncTargets.forEach((item) => void syncAccount(item, realFolderId))}>
                  <ArrowsClockwiseIcon size={19} aria-hidden="true" />
                </button>
              )}
            </div>
            {(previewEnabled || hasRealAccounts) && (
              <>
                <p className="list-scope" role="status">
                  <span>{(searched || online) && (!online || online.input.folderId) ? currentFolder + ' · ' : ''}{accountScope}</span>
                  {online?.state === 'loading' ? ' · 正在联系邮箱' : online?.state === 'failed' ? ' · 搜索失败' : <span> · {rows.length} 封邮件</span>}
                  {!online && syncBusy && <span> · 正在同步</span>}
                </p>
                {hasRealAccounts && (online
                  ? <p className="local-scope">邮箱服务器 · {online.input.folderId ? currentFolder : '常用文件夹 · 跳过垃圾邮件和废纸篓'} · 每账号最多 {searchLimit} 封</p>
                  : <p className="local-scope">本机已同步 · 每账号近 {inboxDays} 天，最多 {inboxLimit} 封</p>)}
                {activeAccount && !online && <AccountStatus account={{ ...activeAccount,
                  lastSyncAt: currentFolderMeta?.lastSyncAt === undefined && realFolderId === inboxFolderId
                    ? activeAccount.lastSyncAt : currentFolderMeta?.lastSyncAt ?? null,
                }} />}
                <div className="filter-toolbar">
                  <div className="read-filter" role="group" aria-label="按已读状态筛选">
                    <button type="button" aria-pressed={readFilter === 'all'} onClick={() => chooseReadFilter('all')}>全部</button>
                    <button type="button" aria-pressed={readFilter === 'unread'} onClick={() => chooseReadFilter('unread')}>
                      未读{!online && <span>{unreadCount}</span>}
                    </button>
                    {hasRealAccounts && <button type="button" aria-pressed={readFilter === 'read'} onClick={() => chooseReadFilter('read')}>已读</button>}
                  </div>
                  {hasRealAccounts && (
                    <button type="button" className="icon-button filter-button" aria-label="搜索筛选" title="搜索筛选"
                      aria-expanded={filtersOpen} aria-controls="search-filters" onClick={() => setFiltersOpen(!filtersOpen)}>
                      <FunnelSimpleIcon size={17} aria-hidden="true" />
                    </button>
                  )}
                </div>
                {hasRealAccounts && filtersOpen && (
                  <div className="search-filters" id="search-filters">
                    <label>关键词范围<select value={searchField} onChange={(event) => {
                      setSearchField(event.currentTarget.value as SearchField);
                      showLocalResults();
                    }}><option value="all">发件人和主题</option><option value="sender">仅发件人</option><option value="subject">仅主题</option></select></label>
                    <div className="field-pair">
                      <label>开始日期<input type="date" value={startDate} max={endDate || undefined} onChange={(event) => {
                        setStartDate(event.currentTarget.value);
                        showLocalResults();
                      }} /></label>
                      <label>结束日期<input type="date" value={endDate} min={startDate || undefined} onChange={(event) => {
                        setEndDate(event.currentTarget.value);
                        showLocalResults();
                      }} /></label>
                    </div>
                  </div>
                )}
                {hasRealAccounts && (
                  <div className="remote-search-toolbar">
                    {activeAccount && realFolderId !== inboxFolderId && <label className="search-folder-toggle">
                      <input type="checkbox" checked={restrictFolder} onChange={(event) => {
                        setRestrictFolder(event.currentTarget.checked);
                        showLocalResults();
                      }} />仅搜索当前文件夹
                    </label>}
                    <div className="remote-search-buttons">
                      <button type="button" className="quiet-button remote-search-button" aria-label="搜索邮箱"
                        disabled={online?.state === 'loading'} aria-busy={online?.state === 'loading' || undefined} onClick={() => void searchMailbox()}>
                        {online?.state === 'loading' ? <ArrowsClockwiseIcon className="search-spinner" size={16} aria-hidden="true" />
                          : <GlobeSimpleIcon size={16} aria-hidden="true" />}
                        {online?.state === 'loading' ? '正在搜索…' : '搜索邮箱'}
                      </button>
                      {online && <button type="button" className="text-button" onClick={showLocalResults}>返回本机结果</button>}
                    </div>
                  </div>
                )}
              </>
            )}
          </header>
          {savingError && <p className="workspace-error" role="alert">未能保存示例数据设置，请重试。</p>}
          {!previewEnabled && notice && <p className="workspace-notice" role="status">{notice}</p>}
          {!online && !!unavailable.length && <p className="workspace-error" role="status">
            当前未能检查 {unavailable.map((item) => item.name + '（' + item.email + '）').join('、')}。
            {unavailable.some(({ lastSyncAt }) => lastSyncAt) && '结果包含此前同步的缓存。'}
          </p>}
          {!online && !!notChecked.length && <p className="workspace-notice" role="status">尚未同步 {notChecked.map((item) => item.name + '（' + item.email + '）').join('、')}。</p>}
          {!online && currentInbox?.error && !previewEnabled && <p className="workspace-error" role="alert">{currentInbox.error}
            <button type="button" className="quiet-button" onClick={() => setInboxRefresh((current) => current + 1)}>重试</button>
          </p>}
          <div className="list-scroll" ref={listRef}>
            {onlineResults && <SearchCoveragePanel coverage={onlineResults.coverage} accounts={realAccounts} hasResults={rows.length > 0} />}
            {rows.length > 0 ? (
              <ul className="messages" aria-label="邮件">
                {rows.map((row) => {
                  const isSelected = selected?.key === row.key;
                  const date = new Date(row.receivedAt);
                  return (
                    <li key={row.key}>
                      <button type="button" className="message-row" aria-label={row.subject}
                        aria-description={row.sender + '，' + row.source.name + (row.source.email ? '，' + row.source.email : '') + '，' + row.folder + '，' + (row.unread ? '未读' : '已读')}
                        aria-current={isSelected ? 'true' : undefined} ref={isSelected ? selectedRowRef : undefined}
                        onClick={() => openMessage(row)}>
                        <span className="read-indicator" data-unread={row.unread} aria-hidden="true" />
                        <span className="message-content">
                          <span className="message-line">
                            <span className="message-sender">{row.sender}</span>
                            <time dateTime={row.receivedAt}>{dayKey.format(date) === (previewEnabled ? sampleDay : today) ? shortTime.format(date) : shortDate.format(date)}</time>
                          </span>
                          <span className="message-subject">{row.subject}</span>
                          {row.preview && <span className="message-snippet">{row.preview}</span>}
                          <span className="message-source" title={row.source.email}>
                            <span>{row.source.name}{row.source.email && <small>{row.source.email}</small>}</span>
                            {row.source.email && <span className="message-folder" title={row.folder}>{row.folder}</span>}
                            {row.hasAttachments && <PaperclipIcon size={13} aria-hidden="true" />}
                          </span>
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : online?.state === 'loading' ? (
              <div className="loading-rows" role="status" aria-label="正在搜索邮箱"><span /><span /><span /></div>
            ) : online?.state === 'failed' ? (
              <EmptyState title="无法搜索邮箱"
                action={<button type="button" className="quiet-button" onClick={() => void searchMailbox()}>重新搜索</button>}>{online.error}</EmptyState>
            ) : onlineResults ? (
              <EmptyState title={onlineResults.coverage.some(({ checkedFolders }) => checkedFolders.length) ? '已检查的文件夹中没有匹配邮件' : '没有可显示的搜索结果'} />
            ) : loadingError ? (
              <EmptyState title="无法打开工作台" action={<button type="button" className="quiet-button" onClick={() => void loadWorkspace()}>重试</button>}>
                读取本地工作台时出错。
              </EmptyState>
            ) : previewEnabled === null || (hasRealAccounts && (!currentInbox || currentInbox.loading)) ? (
              <div className="loading-rows" role="status" aria-label="正在读取工作台"><span /><span /><span /></div>
            ) : !previewEnabled && !hasRealAccounts ? (
              <EmptyState title="连接你的第一个邮箱" action={emptyAccountAction}>
                添加邮箱后，即可在同一处收取、阅读和回复邮件。
              </EmptyState>
            ) : !previewEnabled && (currentInbox?.error || unavailable.length > 0 || notChecked.length > 0 || syncBusy) ? (
              <EmptyState title={syncBusy ? `正在同步${currentFolder}` : '暂无已同步的邮件'}>
                {syncBusy ? '同步完成后会在这里显示邮件。' : '同步后可以查看当前范围内的邮件。'}
              </EmptyState>
            ) : searched ? (
              <EmptyState title="未找到匹配的邮件" action={<button type="button" className="quiet-button" onClick={clearSearch}>清除搜索</button>}>
                {previewEnabled ? '可以换个关键词，或切换账号和文件夹再试。' : '搜索范围为当前账号视图中已同步到本机的邮件。'}
              </EmptyState>
            ) : readFilter !== 'all' ? (
              <EmptyState title={readFilter === 'unread' ? '没有未读邮件' : '没有已读邮件'}
                action={<button type="button" className="quiet-button" onClick={() => chooseReadFilter('all')}>查看全部</button>} />
            ) : (
              <EmptyState title={previewEnabled ? '此文件夹没有邮件' : `${currentFolder}暂无已同步的邮件`} />
            )}
          </div>
        </section>

        <section className="reading-pane" aria-label="邮件阅读区">
          <header className="reading-bar">
            {selected && (
              <>
                <button type="button" className="back-button quiet-button" onClick={returnToList}>
                  <ArrowLeftIcon size={16} aria-hidden="true" />返回列表
                </button>
                <div className="reading-location" aria-label={'所属文件夹 ' + selected.folder + '，来源邮箱 ' + selected.source.name + (selected.source.email ? ' ' + selected.source.email : '')}
                  title={selected.source.email}>
                  <CurrentFolderIcon size={17} aria-hidden="true" />
                  <span>{selected.folder}</span><CaretRightIcon size={12} aria-hidden="true" />
                  <strong>{selected.source.name}</strong><span className="location-provider">{selected.source.email ?? selected.source.provider}</span>
                </div>
                {liveDetail && (
                  <button className="quiet-button reply-button" type="button" onClick={() => setCompose({ reply: liveDetail })}>
                    <ArrowBendUpLeftIcon size={15} aria-hidden="true" />回复
                  </button>
                )}
              </>
            )}
            {!selected && <span>邮件阅读区</span>}
          </header>
          {liveDetail && liveSelection && <MessageActions key={'actions:' + detailKey} message={liveSelection}
            folders={detailFolders?.items ?? []} canMoveFrom={detailSource?.canMoveFrom === true}
            canArchive={realAccounts.get(liveSelection.accountId)?.provider === 'gmail'
              || (detailSource?.canMoveFrom === true && detailSource.kind !== 'archive')}
            folderError={detailFolders?.error} retryFolders={() => loadFolders(liveSelection.accountId)}
            onResult={applyMessageAction} onConnectionIssue={recordConnectionIssue} />}
          <div className="reading-scroll" key={selected?.key}>
            {selected && 'account' in selected.message ? (
              <MessageDetail message={selected.message} headingRef={detailRef} />
            ) : liveDetail ? (
              <RealMessage detail={liveDetail} headingRef={detailRef} theme={theme} onConnectionIssue={recordConnectionIssue} />
            ) : detailState?.error ? (
              <EmptyState title="无法打开邮件" action={<button type="button" className="quiet-button" onClick={() => setDetailRefresh((current) => current + 1)}>重试</button>}>
                {detailState.error}
              </EmptyState>
            ) : selected ? (
              <div className="loading-rows" role="status" aria-label="正在读取邮件"><span /><span /><span /></div>
            ) : (
              <div className="reading-empty"><EnvelopeSimpleOpenIcon size={33} aria-hidden="true" /><p>暂无邮件可读</p></div>
            )}
          </div>
        </section>
      </main>
      {preferencesOpen && <PreferencesDialog theme={theme} appVersion={workspace?.appVersion}
        onChange={changeTheme} onClose={closePreferences} />}
      {accountDialog && workspace && <AccountDialog workspace={workspace} initialPage={accountDialog} onClose={() => setAccountDialog(null)}
        onUpdate={updateAccount} onConnect={connectAccount} onRemove={removeAccount} onConfigure={configureOAuth} />}
      {compose && workspace && <ComposeDialog accounts={workspace.accounts} selectedAccount={account} reply={compose.reply}
        onConnectionIssue={recordConnectionIssue}
        onClose={() => setCompose(null)} onSent={() => {
          setCompose(null);
          setNotice('邮件已发送。');
        }} />}
    </div>
  );
}


function MessageDetail({ message, headingRef }: { message: Message; headingRef: React.RefObject<HTMLHeadingElement | null> }) {
  const source = accounts[message.account];
  const recipient = message.recipient ?? source;
  const date = new Date(message.sentAt);

  return (
    <article className="message-detail" aria-labelledby="message-title">
      <h2 id="message-title" ref={headingRef} tabIndex={-1}>{message.subject}</h2>
      <div className="message-meta">
        <div className="sender-avatar" aria-hidden="true">{message.sender.name.slice(0, 1)}</div>
        <div className="participants">
          <div className="sender-line">
            <strong>{message.sender.name}</strong>
            <span>{message.sender.address}</span>
          </div>
          <div className="recipient-line">
            <span>收件人</span>
            <span>{recipient.name} <span className="recipient-address">&lt;{recipient.address}&gt;</span></span>
          </div>
        </div>
        <time dateTime={message.sentAt}>{fullDate.format(date)}<span>{shortTime.format(date)}</span></time>
      </div>
      <div className="message-body">
        {message.body.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
        {message.items && (
          <ul>
            {message.items.map((item) => <li key={item}>{item}</li>)}
          </ul>
        )}
        {message.signoff && <p className="signoff">{message.signoff}</p>}
      </div>
      {message.attachment && (
        <section className="attachment" aria-labelledby="attachment-title">
          <h3 id="attachment-title"><PaperclipIcon size={16} aria-hidden="true" />附件 <span>1</span></h3>
          <details>
            <summary>
              <FileTextIcon size={23} aria-hidden="true" />
              <span><strong>{message.attachment.name}</strong><small>纯文本</small></span>
              <CaretDownIcon className="attachment-caret" size={16} aria-hidden="true" />
            </summary>
            <p>{message.attachment.text}</p>
          </details>
        </section>
      )}
    </article>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
