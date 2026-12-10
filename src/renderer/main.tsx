import {
  ArchiveBoxIcon,
  ArrowBendUpLeftIcon,
  ArrowsClockwiseIcon,
  ArrowLeftIcon,
  CaretDownIcon,
  CaretRightIcon,
  EnvelopeSimpleOpenIcon,
  EnvelopeSimpleIcon,
  FunnelSimpleIcon,
  FileTextIcon,
  FolderSimpleIcon,
  GlobeSimpleIcon,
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
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultPaneWidths, inboxFolder, inboxFolderId, minimumPaneWidths, searchLimit } from '../shared/mail';
import type {
  AccountGrouping, InboxMessageRef, MailAccount, MailDetail, MailFolder, MailSearchFilters, MailSearchInput, MailSearchResult,
  MailSummary, MailTheme, MarkInboxReadResult, OAuthProviderId, PaneWidths, WorkspaceState,
} from '../shared/mail';
import { AccountDialog } from './account-dialog';
import { AccountNavigation } from './account-navigation';
import { AppearanceMenu } from './appearance-menu';
import { ComposeDialog } from './compose-dialog';
import { AccountStatus, mailConnectionIssue, mailError, mailRequest, ProviderMark } from './mail-ui';
import { MessageActions } from './message-actions';
import type { MessageAction } from './message-actions';
import { PaneSeparator } from './pane-separator';
import { PreferencesDialog } from './preferences-dialog';
import { RealMessage } from './real-message';
import { SearchCoveragePanel } from './search-coverage';
import './bridge';
import './styles.css';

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

const compactMaxWidth = 1099;
const messagePageSize = 200;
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
const dayKey = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

type LocalMessages = { key: string; refresh: number; rows: MailSummary[]; pageCount: number; total: number };
type InboxState = LocalMessages & { loading: boolean; error: string };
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
  subject: string;
  receivedAt: string;
  unread: boolean;
  preview?: string;
  hasAttachments: boolean;
  source: MailAccount;
  folder: string;
  message: MailSummary;
};

function messageKey(message: Pick<MailSummary, 'accountId' | 'folderId' | 'id'>) {
  return JSON.stringify([message.accountId, message.folderId, message.id]);
}

function localSearchBoundary(value: string, nextDay = false) {
  const boundary = new Date(value + 'T00:00:00+08:00');
  if (nextDay) boundary.setUTCDate(boundary.getUTCDate() + 1);
  return boundary.toISOString();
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
  const [account, setAccount] = useState<string | null>(null);
  const [unreadView, setUnreadView] = useState(false);
  const [inboxUnread, setInboxUnread] = useState<Record<string, number | null>>({});
  const [unreadError, setUnreadError] = useState('');
  const [groupingBusy, setGroupingBusy] = useState(false);
  const [groupingError, setGroupingError] = useState('');
  const [batchMode, setBatchMode] = useState(false);
  const [batchSelection, setBatchSelection] = useState(new Map<string, InboxMessageRef>());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchError, setBatchError] = useState('');
  const [batchResult, setBatchResult] = useState<MarkInboxReadResult | null>(null);
  const batchScope = useRef(0);
  const batchPending = useRef(false);
  const pendingMessageActions = useRef(0);
  const [messageActionsBusy, setMessageActionsBusy] = useState(false);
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
  const [selectedRow, setSelectedRow] = useState<Row | null>(null);
  const [pageCount, setPageCount] = useState(1);
  const [returningToList, setReturningToList] = useState(false);
  const [windowWidth, setWindowWidth] = useState(() => window.innerWidth);
  const [paneDraft, setPaneDraft] = useState<PaneWidths | null>(null);
  const [savingPaneWidths, setSavingPaneWidths] = useState(false);
  const [paneError, setPaneError] = useState('');
  const paneWritePending = useRef(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [accountDialog, setAccountDialog] = useState<'providers' | 'accounts' | null>(null);
  const [preferencesOpen, setPreferencesOpen] = useState(false);
  const [theme, setTheme] = useState<MailTheme>('dark');
  const themeChanged = useRef(false);
  const [compose, setCompose] = useState<{ reply?: MailDetail } | null>(null);
  const [notice, setNotice] = useState('');
  const [inbox, setInbox] = useState<InboxState | null>(null);
  const loadedInbox = useRef<LocalMessages | null>(null);
  const [inboxRefresh, setInboxRefresh] = useState(0);
  const [detailRefresh, setDetailRefresh] = useState(0);
  const [detail, setDetail] = useState<{ key: string; value?: MailDetail; error?: string } | null>(null);
  const [syncing, setSyncing] = useState<{ accountId: string; folderId?: string }[]>([]);
  const inFlightSyncs = useRef(new Set<string>());
  const searchRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLButtonElement>(null);
  const navigationRef = useRef<HTMLElement>(null);
  const settingsRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const moreFocus = useRef<{ index: number; button: HTMLButtonElement }>(undefined);
  const openedRow = useRef<HTMLButtonElement>(null);
  const restoreList = useRef<number | null>(null);
  const compactScroll = useRef<number | null>(null);
  const closeReaderRef = useRef<HTMLButtonElement>(null);
  const listTitleRef = useRef<HTMLHeadingElement>(null);
  const detailRef = useRef<HTMLHeadingElement>(null);

  const compactLayout = windowWidth <= compactMaxWidth;
  const preferredWidths = workspace?.paneWidths ?? defaultPaneWidths;
  const activeWidths = paneDraft ?? preferredWidths;
  const listMaximum = Math.max(minimumPaneWidths.listWidth, windowWidth - minimumPaneWidths.readerWidth);
  const listWidth = Math.min(listMaximum, activeWidths.listWidth);
  const paneStyles = { '--desktop-list-width': `${listWidth}px` } as CSSProperties;

  const realAccounts = new Map(workspace?.accounts.map((item) => [item.id, item]));
  const hasRealAccounts = realAccounts.size > 0;
  const accountIds = JSON.stringify([...realAccounts.keys()]);
  const syncTargets = workspace?.accounts.filter(({ id }) => account === null || account === id) ?? [];
  const today = dayKey.format(new Date());
  const activeAccount = account === null ? undefined : realAccounts.get(account);
  const currentFolders = activeAccount ? accountFolders[activeAccount.id] : undefined;
  const visibleFolders = currentFolders?.items.length ? currentFolders.items : [inboxFolder];
  const currentFolderMeta = visibleFolders.find(({ id }) => id === realFolderId);
  const currentFolder = currentFolderMeta?.name ?? realFolderId;
  const accountScope = activeAccount?.name ?? (realAccounts.size + ' 个邮箱账号');
  const queryText = query.trim();
  const searched = !!(queryText || startDate || endDate);
  const effectiveReadFilter = unreadView ? 'unread' : readFilter;
  const localFilters = useMemo<MailSearchFilters>(() => ({
    read: effectiveReadFilter,
    ...(queryText && { [searchField === 'all' ? 'keyword' : searchField]: queryText }),
    since: startDate ? localSearchBoundary(startDate) : undefined,
    before: endDate ? localSearchBoundary(endDate, true) : undefined,
  }), [effectiveReadFilter, queryText, searchField, startDate, endDate]);
  const inboxKey = JSON.stringify([account, realFolderId, localFilters]);
  const currentInbox = inbox?.key === inboxKey ? inbox : null;
  const onlineFolderId = unreadView || (activeAccount && realFolderId !== inboxFolderId && restrictFolder) ? realFolderId : null;
  const onlineResults = online?.state === 'ready' ? online.result : undefined;
  const displayMessages = online ? onlineResults?.messages ?? [] : currentInbox?.rows ?? [];
  const rows: Row[] = displayMessages.flatMap((message) => {
    const source = realAccounts.get(message.accountId);
    if (!source) return [];
    return [{
      key: messageKey(message),
      sender: message.sender.name || message.sender.address || '未知发件人',
      subject: message.subject || '（无主题）',
      receivedAt: message.receivedAt,
      unread: message.unread,
      preview: message.preview,
      hasAttachments: message.hasAttachments,
      source,
      folder: message.folderId === inboxFolderId ? inboxFolder.name : message.folder,
      message,
    }];
  });
  const resultTotal = online ? rows.length : currentInbox?.pageCount ? currentInbox.total : undefined;
  const selecting = unreadView && !online && batchMode;
  const allResultsSelected = Boolean(resultTotal && batchSelection.size === resultTotal);
  const batchFailures = new Map<string, { accountId: string; error: string; count: number }>();
  for (const { accountId, error } of batchResult?.failed ?? []) {
    const key = JSON.stringify([accountId, error]);
    const failure = batchFailures.get(key);
    if (failure) failure.count += 1;
    else batchFailures.set(key, { accountId, error, count: 1 });
  }
  const selected = selectedRow && (rows.find((row) => row.key === selectedRow.key) ?? selectedRow);
  const liveSelection = selected?.message;
  const detailKey = selected?.key;
  const detailAccountId = liveSelection?.accountId;
  const detailMessageId = liveSelection?.id;
  const detailFolderId = liveSelection?.folderId;
  const detailState = detail?.key === detailKey ? detail : null;
  const liveDetail = detailState?.value;
  const detailFolders = detailAccountId ? accountFolders[detailAccountId] : undefined;
  const detailSource = detailFolders?.items.find(({ id }) => id === detailFolderId)
    ?? (detailFolderId === inboxFolderId ? inboxFolder : undefined);
  const CurrentFolderIcon = folderIcons[detailSource?.kind ?? 'custom'];
  const readerOpen = !!selected;
  const compactReaderOpen = compactLayout && readerOpen;
  const inboxUnreadCount = syncTargets.reduce((total, item) => total + (inboxUnread[item.id] ?? 0), 0);
  const unreadCount = !searched && realFolderId === inboxFolderId && syncTargets.every(({ id }) => inboxUnread[id] != null)
    ? inboxUnreadCount : effectiveReadFilter === 'unread' ? resultTotal : undefined;
  const scopedSyncs = syncing.filter((request) => syncTargets.some(({ id }) => id === request.accountId));
  const fullSyncBusy = scopedSyncs.some(({ folderId }) => folderId === undefined);
  const syncBusy = fullSyncBusy || scopedSyncs.some(({ folderId }) => folderId === realFolderId);
  const syncProgress = fullSyncBusy ? '正在同步全部邮件' : `正在同步${currentFolder}`;
  const coverage = syncTargets.map((item) => {
    const folder = accountFolders[item.id]?.items.find(({ id }) => id === realFolderId);
    const lastSyncAt = folder?.lastSyncAt === undefined && realFolderId === inboxFolderId
      ? item.lastSyncAt : folder?.lastSyncAt;
    return { item, folder, lastSyncAt, error: item.syncError || folder?.syncError };
  });
  const unavailable = coverage.filter(({ item }) => item.status !== 'ready');
  const incomplete = coverage.filter(({ item, error }) => item.status === 'ready' && error);
  const unverified = coverage.filter(({ item, folder, lastSyncAt }) => item.status === 'ready' && folder && lastSyncAt && !folder.fullySynced);
  const notChecked = coverage.filter(({ item, lastSyncAt, error }) => item.status === 'ready' && !lastSyncAt && !error
    && !scopedSyncs.some((request) => request.accountId === item.id && (request.folderId === undefined || request.folderId === realFolderId)));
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

  useEffect(() => {
    if (accountIds === '[]') {
      setInboxUnread({});
      setUnreadError('');
      return;
    }
    let current = true;
    void mailRequest(window.mailManager.getInboxUnread()).then((counts) => {
      if (!current) return;
      setInboxUnread(counts);
      setUnreadError('');
    }, (cause: unknown) => {
      if (current) setUnreadError(mailError(cause, '无法读取本机未读数。'));
    });
    return () => { current = false; };
  }, [accountIds, inboxRefresh]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    for (const { id } of workspace?.accounts ?? []) {
      if (!accountFolders[id]) loadFolders(id);
    }
  }, [workspace?.accounts, accountFolders, loadFolders]);

  useEffect(() => {
    let active = true;
    let refresh = 0;
    const unsubscribe = window.mailManager.onInboxSync((id) => {
      setInboxRefresh((current) => current + 1);
      loadFolders(id);
      const request = ++refresh;
      void window.mailManager.getWorkspace().then(({ accounts }) => {
        if (!active || request !== refresh) return;
        const status = new Map(accounts.map(({ id: accountId, status, lastSyncAt, syncError }) =>
          [accountId, { status, lastSyncAt, syncError }]));
        setWorkspace((current) => current && { ...current,
          accounts: current.accounts.map((item) => ({ ...item, ...status.get(item.id) })),
        });
      }, (cause: unknown) => {
        if (active && request === refresh) setNotice(mailError(cause, '无法刷新邮箱连接状态。'));
      });
    });
    return () => { active = false; unsubscribe(); };
  }, [loadFolders]);

  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (event.defaultPrevented || accountDialog || compose || preferencesOpen || document.querySelector('dialog[open]')) return;
      if (hasRealAccounts && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener('keydown', focusSearch);
    return () => window.removeEventListener('keydown', focusSearch);
  }, [hasRealAccounts, accountDialog, compose, preferencesOpen]);

  useEffect(() => {
    function resize() {
      const width = window.innerWidth;
      if (!compactLayout && width <= compactMaxWidth && readerOpen) compactScroll.current = listRef.current?.scrollTop ?? 0;
      setWindowWidth(width);
      if (width <= compactMaxWidth && !paneWritePending.current) setPaneDraft(null);
    }
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [compactLayout, readerOpen]);

  useLayoutEffect(() => {
    if (!compactReaderOpen && compactScroll.current !== null && listRef.current) {
      listRef.current.scrollTop = compactScroll.current;
      compactScroll.current = null;
    }
  }, [compactReaderOpen]);

  useLayoutEffect(() => {
    closeReaderRef.current?.focus({ preventScroll: true });
  }, [detailKey, compactReaderOpen]);

  useLayoutEffect(() => {
    if (liveDetail && document.activeElement === closeReaderRef.current) detailRef.current?.focus({ preventScroll: true });
  }, [liveDetail]);

  useLayoutEffect(() => {
    if (selected || restoreList.current === null) return;
    if (listRef.current) listRef.current.scrollTop = restoreList.current;
    restoreList.current = null;
    (openedRow.current?.isConnected ? openedRow.current : listTitleRef.current)?.focus({ preventScroll: true });
    openedRow.current = null;
  }, [selected]);

  useEffect(() => {
    if (!menuOpen) return;
    const panel = navigationRef.current;
    (panel?.querySelector<HTMLButtonElement>('[aria-pressed="true"]') ?? panel?.querySelector('button'))?.focus();
    function dismissMenu(event: PointerEvent) {
      const target = event.target as Node;
      if (!panel?.contains(target) && !menuRef.current?.contains(target)) setMenuOpen(false);
    }
    window.addEventListener('pointerdown', dismissMenu);
    return () => window.removeEventListener('pointerdown', dismissMenu);
  }, [menuOpen]);

  useEffect(() => {
    if (!hasRealAccounts) {
      loadedInbox.current = null;
      setInbox(null);
      return;
    }
    let current = true;
    const previous = loadedInbox.current?.key === inboxKey ? loadedInbox.current : null;
    const sameSnapshot = previous?.refresh === inboxRefresh && previous.pageCount <= pageCount;
    const firstPage = sameSnapshot ? previous.pageCount : 0;
    if (firstPage === pageCount && previous) {
      setInbox({ ...previous, loading: false, error: '' });
      return;
    }
    const empty = { key: inboxKey, refresh: inboxRefresh, rows: [], pageCount: 0, total: 0 };
    setInbox((displayed) => ({ ...(displayed?.key === inboxKey ? displayed : previous ?? empty), loading: true, error: '' }));
    const requests = Array.from({ length: pageCount - firstPage }, (_, i) => mailRequest(
      window.mailManager.getMessages(account, realFolderId, (firstPage + i) * messagePageSize, localFilters),
    ));
    void Promise.all(requests).then((pages) => {
      if (!current) return;
      const unique = new Map((sameSnapshot ? previous.rows : []).map((message) => [messageKey(message), message]));
      for (const { messages } of pages) {
        for (const message of messages) unique.set(messageKey(message), message);
      }
      const total = pages.at(-1)!.total;
      const loaded = { key: inboxKey, refresh: inboxRefresh, rows: [...unique.values()], pageCount, total };
      loadedInbox.current = loaded;
      setInbox({ ...loaded, loading: false, error: '' });
    }, (cause: unknown) => {
      if (current) setInbox({ ...(previous ?? empty), loading: false, error: mailError(cause, '无法读取已同步的邮件。') });
    });
    return () => { current = false; };
  }, [hasRealAccounts, account, realFolderId, inboxKey, inboxRefresh, localFilters, pageCount]);

  useLayoutEffect(() => {
    if (!moreFocus.current || !currentInbox || currentInbox.loading) return;
    const { index, button } = moreFocus.current;
    moreFocus.current = undefined;
    if (!currentInbox.error && (document.activeElement === button || document.activeElement === document.body)) {
      listRef.current?.querySelector('.messages')?.children[index]?.querySelector('button')?.focus();
    }
  }, [currentInbox]);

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
      if (current) {
        recordConnectionIssue(detailAccountId, cause);
        setDetail({ key: detailKey, error: mailError(cause, '无法打开这封邮件。') });
      }
    });
    return () => { current = false; };
  }, [detailKey, detailAccountId, detailMessageId, detailFolderId, detailRefresh, recordConnectionIssue]);

  function resetList() {
    batchScope.current += 1;
    setBatchSelection(new Map());
    setBatchResult(null);
    setBatchError('');
    setPageCount(1);
    moreFocus.current = undefined;
    openedRow.current = null;
    restoreList.current = null;
    compactScroll.current = null;
    setSelectedRow(null);
    setReturningToList(false);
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

  function chooseAccount(nextAccount: string | null) {
    setAccount(nextAccount);
    setUnreadView(false);
    setBatchMode(false);
    setRealFolderId(inboxFolderId);
    setRestrictFolder(false);
    showLocalResults();
    if (menuOpen) closeMenu();
  }

  function chooseUnreadView() {
    chooseAccount(null);
    setUnreadView(true);
  }

  function chooseRealFolder(nextFolder: MailFolder) {
    setUnreadView(false);
    setBatchMode(false);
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
    const id = ++searchId.current;
    const input: MailSearchInput = {
      ...localFilters, accountId: account, folderId: onlineFolderId,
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

  function openMessage(row: Row, button: HTMLButtonElement) {
    if (compactLayout) compactScroll.current = listRef.current?.scrollTop ?? 0;
    openedRow.current = button;
    setSelectedRow(row);
    setReturningToList(false);
  }

  const returnToList = useCallback(() => {
    restoreList.current = compactScroll.current ?? listRef.current?.scrollTop ?? 0;
    setSelectedRow(null);
    setReturningToList(true);
    if (!paneWritePending.current) setPaneDraft(null);
  }, []);

  useEffect(() => {
    if (!detailKey) return;
    function closeOnEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')
        || document.querySelector('.appearance-popover:popover-open')) return;
      event.preventDefault();
      if (menuOpen) closeMenu();
      else returnToList();
    }
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [detailKey, menuOpen, returnToList]);

  function showMoreMessages(button: HTMLButtonElement) {
    if (!currentInbox || currentInbox.loading || moreFocus.current) return;
    moreFocus.current = { index: rows.length, button };
    if (currentInbox.error) setInboxRefresh((current) => current + 1);
    else setPageCount(currentInbox.pageCount + 1);
  }

  function toggleBatchMode() {
    setBatchMode(!batchMode);
    setBatchSelection(new Map());
    setBatchResult(null);
    setBatchError('');
  }

  async function selectAllResults() {
    if (batchPending.current) return;
    if (allResultsSelected) {
      setBatchSelection(new Map());
      return;
    }
    const scope = batchScope.current;
    batchPending.current = true;
    setBatchBusy(true);
    setBatchError('');
    try {
      const refs = await mailRequest(window.mailManager.getInboxMessageRefs(account, localFilters));
      if (scope === batchScope.current) setBatchSelection(new Map(refs.map((ref) => [messageKey({ ...ref, folderId: inboxFolderId }), ref])));
    } catch (cause) {
      if (scope === batchScope.current) setBatchError(mailError(cause, '无法选择全部邮件，请重试。'));
    } finally {
      batchPending.current = false;
      setBatchBusy(false);
    }
  }

  function changeMessageActionsBusy(change: 1 | -1) {
    pendingMessageActions.current += change;
    setMessageActionsBusy(pendingMessageActions.current > 0);
  }

  async function markSelectedRead() {
    if (batchPending.current || pendingMessageActions.current || !batchSelection.size) return;
    const scope = batchScope.current;
    const refs = [...batchSelection.values()];
    batchPending.current = true;
    setBatchBusy(true);
    setBatchError('');
    setBatchResult(null);
    let result: MarkInboxReadResult;
    try {
      result = await mailRequest(window.mailManager.markInboxRead(refs));
    } catch (cause) {
      const error = mailError(cause, '无法标记所选邮件，请重试。');
      result = { updated: [], failed: refs.map((ref) => ({ ...ref, error })) };
    } finally {
      batchPending.current = false;
      setBatchBusy(false);
    }

    const updatedKeys = new Set(result.updated.map((ref) => messageKey({ ...ref, folderId: inboxFolderId })));
    if (updatedKeys.size) {
      const changeRows = (items: MailSummary[], filter: ReadFilter = 'all') => items.flatMap((item) => {
        if (!updatedKeys.has(messageKey(item))) return [item];
        return filter === 'unread' ? [] : [{ ...item, unread: false }];
      });
      setInbox((current) => current && { ...current, rows: changeRows(current.rows, effectiveReadFilter) });
      setOnline((current) => current?.state === 'ready'
        ? { ...current, result: { ...current.result, messages: changeRows(current.result.messages, current.input.read) } }
        : current);
      if (scope === batchScope.current) setSelectedRow((row) => row && updatedKeys.has(row.key) ? null : row);
    }
    const connectionIssues = new Map<string, Pick<MailAccount, 'status' | 'syncError'>>();
    for (const { accountId, code, error } of result.failed) {
      if (code === 'auth' || code === 'network') {
        connectionIssues.set(accountId, { status: code === 'auth' ? 'reauthorize' : 'offline', syncError: error });
      }
    }
    if (connectionIssues.size) setWorkspace((current) => current && { ...current,
      accounts: current.accounts.map((item) => ({ ...item, ...connectionIssues.get(item.id) })),
    });
    setInboxRefresh((current) => current + 1);
    if (scope === batchScope.current) {
      setBatchResult(result);
      setBatchSelection(new Map(result.failed.map(({ accountId, id }) => [messageKey({ accountId, id, folderId: inboxFolderId }), { accountId, id }])));
    }
  }

  async function syncAccount(item: MailAccount, folderId?: string) {
    const fullKey = JSON.stringify([item.id, null]);
    const key = JSON.stringify([item.id, folderId ?? null]);
    if (inFlightSyncs.current.has(fullKey) || inFlightSyncs.current.has(key)) return;
    inFlightSyncs.current.add(key);
    setSyncing((current) => [...current, { accountId: item.id, folderId }]);
    setNotice('');
    try {
      const result = await (folderId === undefined
        ? window.mailManager.syncAccount(item.id)
        : window.mailManager.syncAccount(item.id, folderId));
      let updated: MailAccount | undefined;
      if (result.ok) {
        updated = result.value;
      } else {
        const current = await window.mailManager.getWorkspace();
        const stored = current.accounts.find(({ id }) => id === item.id);
        if (stored) updated = { ...stored, syncError: result.error };
      }
      if (updated) updateSyncStatus(updated);
      loadFolders(item.id);
    } catch (cause) {
      updateSyncStatus({ ...item, syncError: mailError(cause, '无法完成同步，请重试。') });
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

  async function changeGrouping(mode: AccountGrouping) {
    setGroupingBusy(true);
    setGroupingError('');
    try {
      await mailRequest(window.mailManager.setAccountGrouping(mode));
      setWorkspace((current) => current && { ...current, accountGrouping: mode });
    } catch (cause) {
      setGroupingError(mailError(cause, '无法切换账号分组。'));
    } finally {
      setGroupingBusy(false);
    }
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
    setInbox((current) => current && { ...current, rows: changeRows(current.rows, effectiveReadFilter) });
    setOnline((current) => current?.state === 'ready'
      ? { ...current, result: { ...current.result, messages: changeRows(current.result.messages, current.input.read) } }
      : current);
    setInboxRefresh((current) => current + 1);
    if (!staysInFolder || (action === 'read' && effectiveReadFilter !== 'all')) {
      setSelectedRow((current) => current?.key === key ? null : current);
      setNotice(action === 'archive' ? '邮件已归档。' : action === 'move' ? `邮件已移动到 ${target?.name}。`
        : message.unread ? '邮件已标为已读。' : '邮件已标为未读。');
    }
  }

  async function savePaneWidth(pane: keyof PaneWidths, width: number) {
    if (paneWritePending.current) return;
    if (preferredWidths[pane] === width) {
      setPaneDraft(null);
      return;
    }
    const widths = { ...preferredWidths, [pane]: width };
    paneWritePending.current = true;
    setPaneDraft(widths);
    setSavingPaneWidths(true);
    setPaneError('');
    try {
      await mailRequest(window.mailManager.setPaneWidths(widths));
      setWorkspace((current) => current && { ...current, paneWidths: widths });
    } catch {
      setPaneError('无法保存栏宽，请重试。');
    } finally {
      paneWritePending.current = false;
      setPaneDraft(null);
      setSavingPaneWidths(false);
    }
  }

  return (
    <div className="app" style={paneStyles}>
      <header className="titlebar">
        <div className="brand">
          <span className="brand-mark"><EnvelopeSimpleOpenIcon size={19} weight="bold" aria-hidden="true" /></span>
          <span className="brand-name">MailManager</span>
        </div>
        <div className="search-field" role="search">
          <MagnifyingGlassIcon size={16} aria-hidden="true" />
          <input ref={searchRef} type="search" aria-label="搜索邮件" placeholder="搜索邮件" value={query}
            disabled={!hasRealAccounts} onChange={(event) => changeQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && searched) {
                event.preventDefault();
                clearSearch();
              }
            }} />
          {query ? (
            <button className="icon-button clear-search" type="button" aria-label="清除搜索" onClick={clearSearch}>
              <XIcon size={15} aria-hidden="true" />
            </button>
          ) : <kbd aria-hidden="true">Ctrl K</kbd>}
        </div>
        <div className="title-actions">
          {hasRealAccounts && <button type="button" className="primary-button compose-button" aria-label="写邮件" title="写邮件"
            onClick={() => { setMenuOpen(false); setCompose({}); }}><PencilSimpleIcon size={17} aria-hidden="true" /><span>写邮件</span></button>}
          {workspace && <div className="account-switcher" onBlur={(event) => {
            if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setMenuOpen(false);
          }} onKeyDown={(event) => {
            if (event.key === 'Escape' && menuOpen) {
              event.preventDefault();
              closeMenu();
            }
          }}>
            <button type="button" className="quiet-button account-switcher-trigger" aria-label="切换邮箱" aria-expanded={menuOpen}
              aria-controls="account-navigation" title={activeAccount?.email ?? '所有账号'} ref={menuRef} onClick={() => setMenuOpen(!menuOpen)}>
              {activeAccount ? <ProviderMark provider={activeAccount.provider} inline /> : <StackIcon size={17} aria-hidden="true" />}
              <span>{activeAccount?.name ?? '所有账号'}</span><CaretDownIcon size={12} aria-hidden="true" />
            </button>
            <nav className="account-popover" ref={navigationRef} id="account-navigation" aria-label="邮箱账号" hidden={!menuOpen}>
              <AccountNavigation accounts={workspace.accounts} grouping={workspace.accountGrouping} groupingBusy={groupingBusy}
                groupingError={groupingError} unread={inboxUnread} unreadError={unreadError} account={account}
                syncing={syncing} chooseAccount={chooseAccount} onGroupingChange={(mode) => void changeGrouping(mode)}
                retryUnread={() => setInboxRefresh((current) => current + 1)}
                addAccount={() => { closeMenu(); setAccountDialog('providers'); }}
                manageAccounts={() => { closeMenu(); setAccountDialog('accounts'); }} />
            </nav>
          </div>}
          {workspace && <AppearanceMenu theme={theme} performanceMode={workspace.performanceMode} onThemeChange={changeTheme}
            onPerformanceModeChange={(performanceMode) => setWorkspace((current) => current && { ...current, performanceMode })} />}
          <button type="button" className="icon-button settings-button" aria-label="设置" title="设置"
            ref={settingsRef} onClick={() => { setMenuOpen(false); setPreferencesOpen(true); }}>
            <GearSixIcon size={19} aria-hidden="true" />
          </button>
        </div>
      </header>

      <main className="workspace" data-reader-open={readerOpen} data-compact-detail={compactReaderOpen} data-returning-to-list={returningToList}
        aria-busy={workspace === null && !loadingError}>
        <section className="mail-list" id="mail-list-pane" aria-labelledby="list-title">
          <header className="list-header">
            {hasRealAccounts && <div className="list-views" role="group" aria-label="邮件视图">
              {activeAccount && <label className="folder-picker">
                <FolderSimpleIcon size={16} aria-hidden="true" />
                <select aria-label="切换文件夹" value={realFolderId} onChange={(event) => {
                  const folder = visibleFolders.find(({ id }) => id === event.currentTarget.value)!;
                  chooseRealFolder(folder);
                }}>
                  {visibleFolders.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                </select>
              </label>}
              <button type="button" className="quiet-button" aria-pressed={unreadView}
                onClick={() => unreadView ? chooseRealFolder(inboxFolder) : chooseUnreadView()}>
                <EnvelopeSimpleIcon size={16} aria-hidden="true" />全部未读
              </button>
              {currentFolders?.loading && currentFolders.items.length === 0 &&
                <p className="folder-status" role="status">正在读取文件夹…</p>}
              {currentFolders?.error && activeAccount &&
                <p className="folder-status folder-error" role="status">{currentFolders.error}{' '}
                  <button className="text-button" type="button" onClick={() => loadFolders(activeAccount.id)}>重试</button>
                </p>}
            </div>}
            <div className="list-title-row">
              <h1 id="list-title" tabIndex={-1} ref={listTitleRef}>{online ? '邮箱搜索结果' : unreadView ? '全部未读' : searched ? '本机搜索结果' : currentFolder}</h1>
              {hasRealAccounts && !online && (
                <button type="button" className="quiet-button sync-button" disabled={fullSyncBusy} aria-busy={fullSyncBusy || undefined}
                  title={activeAccount ? '同步当前账号的所有可访问文件夹' : '同步所有账号的可访问文件夹'}
                  onClick={() => syncTargets.forEach((item) => void syncAccount(item))}>
                  <ArrowsClockwiseIcon size={16} aria-hidden="true" />同步全部邮件
                </button>
              )}
            </div>
            {hasRealAccounts && (
              <>
                <p className="list-scope" role="status">
                  <span>{(searched || online) && (!online || online.input.folderId) ? currentFolder + ' · ' : ''}{accountScope}</span>
                  {online?.state === 'loading' ? ' · 正在联系邮箱' : online?.state === 'failed' ? ' · 搜索失败'
                    : resultTotal !== undefined && <span> · {resultTotal.toLocaleString('zh-CN')} 封邮件</span>}
                  {!online && syncBusy && <span> · {syncProgress}</span>}
                </p>
                {online
                  ? <p className="local-scope">邮箱服务器 · {online.input.folderId ? currentFolder : '常用文件夹 · 跳过垃圾邮件和废纸篓'} · 每账号最多 {searchLimit} 封</p>
                  : <p className="local-scope">{unreadView ? '本机收件箱索引' : '本机邮件索引'}</p>}
                {activeAccount && !online && <AccountStatus account={{ ...activeAccount,
                  lastSyncAt: coverage[0].lastSyncAt ?? null,
                  syncError: activeAccount.status === 'ready' ? null : activeAccount.syncError,
                }} />}
                <div className="filter-toolbar">
                  {unreadView ? !online && <button type="button" className="quiet-button" disabled={batchBusy || (!selecting && !rows.length)}
                    onClick={toggleBatchMode}>{selecting ? '退出选择' : '选择邮件'}</button> :
                    <div className="read-filter" role="group" aria-label="按已读状态筛选">
                      <button type="button" aria-pressed={readFilter === 'all'} onClick={() => chooseReadFilter('all')}>全部</button>
                      <button type="button" aria-pressed={readFilter === 'unread'} onClick={() => chooseReadFilter('unread')}>
                        未读{!online && unreadCount !== undefined && <span>{unreadCount.toLocaleString('zh-CN')}</span>}
                      </button>
                      <button type="button" aria-pressed={readFilter === 'read'} onClick={() => chooseReadFilter('read')}>已读</button>
                    </div>}
                  <div className="remote-search-buttons">
                    <button type="button" className="quiet-button remote-search-button" aria-label="搜索邮箱"
                      disabled={online?.state === 'loading'} aria-busy={online?.state === 'loading' || undefined} onClick={() => void searchMailbox()}>
                      {online?.state === 'loading' ? <ArrowsClockwiseIcon className="search-spinner" size={16} aria-hidden="true" />
                        : <GlobeSimpleIcon size={16} aria-hidden="true" />}
                      {online?.state === 'loading' ? '正在搜索…' : '搜索邮箱'}
                    </button>
                    <button type="button" className="icon-button filter-button" aria-label="搜索筛选" title="搜索筛选"
                      aria-expanded={filtersOpen} aria-controls="search-filters" onClick={() => setFiltersOpen(!filtersOpen)}>
                      <FunnelSimpleIcon size={17} aria-hidden="true" />
                    </button>
                  </div>
                </div>
                {filtersOpen && (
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
                {(online || (activeAccount && realFolderId !== inboxFolderId)) && <div className="remote-search-toolbar">
                  {activeAccount && realFolderId !== inboxFolderId && <label className="search-folder-toggle">
                    <input type="checkbox" checked={restrictFolder} onChange={(event) => {
                      setRestrictFolder(event.currentTarget.checked);
                      showLocalResults();
                    }} />仅搜索当前文件夹
                  </label>}
                  {online && <button type="button" className="text-button" onClick={showLocalResults}>返回本机结果</button>}
                </div>}
                {selecting && <div className="batch-toolbar" role="group" aria-label="批量标为已读" aria-busy={batchBusy}>
                  <button type="button" className="text-button" disabled={batchBusy || !resultTotal}
                    onClick={() => void selectAllResults()}>
                    {allResultsSelected ? '取消全选' : '全选当前筛选结果'}
                  </button>
                  <span className="batch-selected-count" role="status">已选 {batchSelection.size} 封</span>
                  <button type="button" className="quiet-button" disabled={batchBusy || messageActionsBusy || !batchSelection.size}
                    onClick={() => void markSelectedRead()}>批量标为已读</button>
                  {batchError && <p className="form-error" role="alert">{batchError}</p>}
                </div>}
              </>
            )}
          </header>
          {paneError && <p className="workspace-error" role="alert">{paneError}</p>}
          {notice && <p className="workspace-notice" role="status">{notice}</p>}
          <div className="list-scroll" ref={listRef}>
            {!online && !!unavailable.length && <p className="workspace-error" role="status">
              当前未能检查 {unavailable.map(({ item }) => item.name + '（' + item.email + '）').join('、')}。
              {unavailable.some(({ lastSyncAt }) => lastSyncAt) && '结果包含此前同步的索引。'}
            </p>}
            {!online && !!incomplete.length && <p className="workspace-error" role="status">
              同步未覆盖全部目标文件夹。{incomplete.map(({ item, error }) => `${item.name}（${item.email}）：${error}`).join('；')}
            </p>}
            {!online && !!notChecked.length && <p className="workspace-notice" role="status">
              尚未同步当前文件夹：{notChecked.map(({ item }) => item.name + '（' + item.email + '）').join('、')}。
            </p>}
            {!online && !!unverified.length && <p className="workspace-notice" role="status">
              当前文件夹含旧索引：{unverified.map(({ item }) => item.name).join('、')}。同步全部邮件可补齐索引。
            </p>}
            {!online && currentInbox?.error && <p className="workspace-error" role="alert">{currentInbox.error}
              <button type="button" className="quiet-button" onClick={() => setInboxRefresh((current) => current + 1)}>重试</button>
            </p>}
            <div className="mail-list-content">
              {batchResult && <div className="batch-result">
                <p className="workspace-notice" role="status">已将 {batchResult.updated.length} 封邮件标为已读。
                  {batchResult.failed.length > 0 && ` ${batchResult.failed.length} 封标记失败。`}</p>
                {batchFailures.size > 0 && <ul className="batch-failures" aria-label="批量标记失败账号和原因">
                  {[...batchFailures].map(([key, failure]) => {
                    const source = realAccounts.get(failure.accountId);
                    return <li className="batch-failure" key={key}>{source ? `${source.name}（${source.email}）` : '已移除的账号'} · {failure.count} 封：{failure.error}</li>;
                  })}
                </ul>}
              </div>}
              {online?.state === 'ready' && <SearchCoveragePanel key={online.id} coverage={online.result.coverage} accounts={realAccounts} hasResults={rows.length > 0} />}
              {rows.length > 0 ? <>
                <ul className="messages" aria-label="邮件">
                  {rows.map((row) => {
                    const isSelected = selected?.key === row.key;
                    const date = new Date(row.receivedAt);
                    return (
                      <li key={row.key} className={selecting ? 'message-with-checkbox' : undefined}>
                        {selecting && <label className="batch-checkbox">
                          <input type="checkbox" checked={batchSelection.has(row.key)} disabled={batchBusy}
                            aria-label={`选择 ${row.subject}（${row.source.name}）`} onChange={(event) => {
                              const { checked } = event.currentTarget;
                              setBatchSelection((current) => {
                                const next = new Map(current);
                                if (checked) next.set(row.key, { accountId: row.message.accountId, id: row.message.id });
                                else next.delete(row.key);
                                return next;
                              });
                            }} />
                        </label>}
                        <button type="button" className="message-row" aria-label={row.subject}
                          aria-description={row.sender + '，' + row.source.name + '，' + row.source.email + '，' + row.folder + '，' + (row.unread ? '未读' : '已读')}
                          aria-current={isSelected ? 'true' : undefined}
                          onClick={(event) => openMessage(row, event.currentTarget)}>
                          <span className="read-indicator" data-unread={row.unread} aria-hidden="true" />
                          <span className="message-content">
                            <span className="message-line">
                              <span className="message-sender">{row.sender}</span>
                              <span className="message-subject">{row.subject}</span>
                              <time dateTime={row.receivedAt}>{dayKey.format(date) === today ? shortTime.format(date) : shortDate.format(date)}</time>
                            </span>
                            <span className="message-secondary">
                              <span className="message-source" title={row.source.email}>
                                <ProviderMark provider={row.source.provider} inline />
                                <span>{row.source.name}</span>
                                {row.source.name !== row.source.email && <small>{row.source.email}</small>}
                              </span>
                              <span className="message-folder" title={row.folder}>{row.folder}</span>
                              {row.preview && <span className="message-snippet">{row.preview}</span>}
                              {row.hasAttachments && <PaperclipIcon className="message-paperclip" size={14} aria-hidden="true" />}
                            </span>
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
                {!online && currentInbox && currentInbox.pageCount * messagePageSize < currentInbox.total && <div className="list-load-more">
                  <span>已显示 {rows.length.toLocaleString('zh-CN')} / {currentInbox.total.toLocaleString('zh-CN')} 封</span>
                  <button type="button" className="quiet-button" aria-disabled={currentInbox.loading || undefined}
                    aria-busy={currentInbox.loading || undefined} onClick={(event) => showMoreMessages(event.currentTarget)}>
                    {currentInbox.loading ? '正在加载…' : currentInbox.error ? '重新加载' : '加载更多'}
                  </button>
                </div>}
              </> : online?.state === 'loading' ? (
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
              ) : workspace === null || (hasRealAccounts && (!currentInbox || currentInbox.loading)) ? (
                <div className="loading-rows" role="status" aria-label="正在读取工作台"><span /><span /><span /></div>
              ) : !hasRealAccounts ? (
                <EmptyState title="连接你的第一个邮箱" action={emptyAccountAction}>
                  添加邮箱后，即可在同一处收取、阅读和回复邮件。
                </EmptyState>
              ) : currentInbox?.error || unavailable.length > 0 || incomplete.length > 0 || notChecked.length > 0 || syncBusy ? (
                <EmptyState title={syncBusy ? syncProgress : '暂无已同步的邮件'}>
                  {syncBusy ? '同步完成后会在这里显示邮件。' : '同步后可以查看当前范围内的邮件。'}
                </EmptyState>
              ) : searched ? (
                <EmptyState title="未找到匹配的邮件" action={<button type="button" className="quiet-button" onClick={clearSearch}>清除搜索</button>}>
                  搜索范围为当前账号视图中已同步到本机的邮件。
                </EmptyState>
              ) : unreadView ? (
                <EmptyState title="没有未读邮件" />
              ) : readFilter !== 'all' ? (
                <EmptyState title={readFilter === 'unread' ? '没有未读邮件' : '没有已读邮件'}
                  action={<button type="button" className="quiet-button" onClick={() => chooseReadFilter('all')}>查看全部</button>} />
              ) : (
                <EmptyState title={`${currentFolder}暂无已同步的邮件`} />
              )}
            </div>
          </div>
        </section>

        {selected && !compactLayout && <PaneSeparator pane="listWidth" width={listWidth} maximum={listMaximum} saving={savingPaneWidths}
          onPreview={(width) => setPaneDraft(width === null ? null : { ...preferredWidths, listWidth: width })}
          onCommit={(width) => void savePaneWidth('listWidth', width)} />}
        {selected && <section className="reading-pane" aria-label="邮件阅读区">
          <header className="reading-bar">
            {compactLayout && <button type="button" className="back-button quiet-button" ref={closeReaderRef} onClick={returnToList}>
              <ArrowLeftIcon size={16} aria-hidden="true" />返回列表
            </button>}
            <div className="reading-location" aria-label={'所属文件夹 ' + selected.folder + '，来源邮箱 ' + selected.source.name + ' ' + selected.source.email}
              title={selected.source.email}>
              <CurrentFolderIcon size={17} aria-hidden="true" />
              <span>{selected.folder}</span><CaretRightIcon size={12} aria-hidden="true" />
              <ProviderMark provider={selected.source.provider} inline />
              <strong>{selected.source.name}</strong><span className="location-provider">{selected.source.email}</span>
            </div>
            {liveDetail && <button className="quiet-button reply-button" type="button" onClick={() => setCompose({ reply: liveDetail })}>
              <ArrowBendUpLeftIcon size={15} aria-hidden="true" />回复
            </button>}
            {!compactLayout && <button type="button" className="icon-button close-reader" aria-label="关闭阅读区" title="关闭阅读区 (Esc)"
              ref={closeReaderRef} onClick={returnToList}>
              <XIcon size={18} aria-hidden="true" />
            </button>}
          </header>
          {liveDetail && liveSelection && <MessageActions key={'actions:' + detailKey} message={liveSelection}
            folders={detailFolders?.items ?? []} canMoveFrom={detailSource?.canMoveFrom === true}
            canArchive={realAccounts.get(liveSelection.accountId)?.provider === 'gmail'
              || (detailSource?.canMoveFrom === true && detailSource.kind !== 'archive')}
            folderError={detailFolders?.error} retryFolders={() => loadFolders(liveSelection.accountId)}
            disabled={batchBusy} onPendingChange={changeMessageActionsBusy}
            onResult={applyMessageAction} onConnectionIssue={recordConnectionIssue} />}
          <div className="reading-scroll" key={selected.key}>
            {liveDetail ? (
              <RealMessage detail={liveDetail} headingRef={detailRef} readingMode={workspace?.readingMode ?? 'html'}
                onConnectionIssue={recordConnectionIssue} onEscape={returnToList} />
            ) : detailState?.error ? (
              <EmptyState title="无法打开邮件" action={<button type="button" className="quiet-button" onClick={() => setDetailRefresh((current) => current + 1)}>重试</button>}>
                {detailState.error}
              </EmptyState>
            ) : (
              <div className="loading-rows" role="status" aria-label="正在读取邮件"><span /><span /><span /></div>
            )}
          </div>
        </section>}
      </main>
      {preferencesOpen && <PreferencesDialog workspace={workspace}
        onReadingModeChange={(readingMode) => setWorkspace((current) => current && { ...current, readingMode })}
        onCloseToTrayChange={(closeToTray) => setWorkspace((current) => current && { ...current, closeToTray })}
        onClose={closePreferences} />}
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

createRoot(document.getElementById('root')!).render(<App />);
