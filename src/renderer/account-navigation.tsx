import { CaretRightIcon, EnvelopeSimpleIcon, FolderSimpleIcon, StackIcon } from '@phosphor-icons/react';
import { useState } from 'react';
import type { AccountGrouping, MailAccount, ProviderId } from '../shared/mail';
import { accountStatuses, ProviderMark, providers } from './mail-ui';

export function AccountNavigation({ accounts, grouping, groupingBusy, groupingError, unread, unreadError, account, unreadView,
  syncing, chooseAccount, onGroupingChange, retryUnread }: {
  accounts: MailAccount[];
  grouping: AccountGrouping;
  groupingBusy: boolean;
  groupingError: string;
  unread: Record<string, number | null>;
  unreadError: string;
  account: string | null;
  unreadView: boolean;
  syncing: { accountId: string }[];
  chooseAccount: (id: string | null, unreadView?: boolean) => void;
  onGroupingChange: (mode: AccountGrouping) => void;
  retryUnread: () => void;
}) {
  const [collapsed, setCollapsed] = useState(new Set<string>());
  const groups = new Map<string, { name: string; provider?: ProviderId; accounts: MailAccount[] }>();
  if (grouping === 'provider') {
    for (const provider of Object.keys(providers) as ProviderId[]) {
      const members = accounts.filter((item) => item.provider === provider);
      if (members.length) groups.set(`provider:${provider}`, { name: providers[provider].name, provider, accounts: members });
    }
  } else {
    for (const item of accounts) {
      const id = `custom:${item.groupName ?? ''}`;
      const group = groups.get(id);
      if (group) group.accounts.push(item);
      else groups.set(id, { name: item.groupName ?? '未分组', accounts: [item] });
    }
  }

  if (!accounts.length) return <p className="sidebar-empty">暂无邮箱账号</p>;

  return <>
    <button type="button" className="navigation-row" aria-pressed={account === null && !unreadView} onClick={() => chooseAccount(null)}>
      <StackIcon size={18} aria-hidden="true" /><span className="navigation-name">所有账号</span>
    </button>
    <button type="button" className="navigation-row" aria-current={unreadView ? 'page' : undefined} onClick={() => chooseAccount(null, true)}>
      <EnvelopeSimpleIcon size={18} aria-hidden="true" /><span className="navigation-name">全部未读</span>
    </button>
    <div className="account-grouping">
      <select aria-label="账号分组方式" value={grouping} disabled={groupingBusy}
        onChange={(event) => onGroupingChange(event.currentTarget.value as AccountGrouping)}>
        <option value="provider">按平台</option>
        <option value="custom">按自定义分组</option>
      </select>
      {groupingError && <p className="sidebar-grouping-error" role="alert">{groupingError}</p>}
      {unreadError && <p className="sidebar-grouping-error" role="status">{unreadError}{' '}
        <button type="button" className="text-button" onClick={retryUnread}>重试</button>
      </p>}
    </div>
    {[...groups].map(([id, group]) => {
      const open = !collapsed.has(id);
      return <div className="account-group" key={id}>
        <button type="button" className="navigation-row account-group-toggle" aria-expanded={open} title={group.name} onClick={() => {
          setCollapsed((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
          });
        }}>
          {group.provider ? <ProviderMark provider={group.provider} inline /> : <FolderSimpleIcon size={16} aria-hidden="true" />}
          <span className="navigation-name">{group.name}</span><CaretRightIcon size={13} className="group-caret" aria-hidden="true" />
        </button>
        {open && <div className="account-group-members">
          {group.accounts.map((item) => {
            const status = syncing.some((request) => request.accountId === item.id) ? 'syncing'
              : item.status === 'ready' && item.syncError ? 'incomplete' : item.status;
            const statusLabel = status === 'syncing' ? '正在同步' : status === 'incomplete' ? '同步不完整' : accountStatuses[status];
            const count = unread[item.id];
            const stale = (item.status !== 'ready' || item.syncError) && typeof count === 'number';
            const countLabel = count === undefined ? (unreadError ? '未读数不可用' : '正在读取未读数')
              : count === null ? '待同步' : `${count} 封本机未读${stale ? ' · 旧索引' : ''}`;
            return <button className="account-row real-account-row" type="button" key={item.id} aria-pressed={account === item.id}
              title={`${item.email} · ${statusLabel} · ${countLabel}`} onClick={() => chooseAccount(item.id)}>
              {!group.provider && <ProviderMark provider={item.provider} inline />}
              <span className="account-name">
                <span>{item.name}</span>
                <small>{item.email}</small>
                {(status !== 'ready' || stale) && <small className="connection-status" data-status={status}>
                  {status === 'ready' ? '旧索引' : `${statusLabel}${stale ? ' · 旧索引' : ''}`}
                </small>}
              </span>
              <span className="account-unread" data-state={stale ? 'stale' : count == null ? 'pending' : undefined}
                aria-label={countLabel}>{count === undefined ? (unreadError ? '—' : '…') : count ?? '待同步'}</span>
            </button>;
          })}
        </div>}
      </div>;
    })}
  </>;
}
