import { CaretDownIcon } from '@phosphor-icons/react';
import { searchLimit } from '../shared/mail';
import type { MailAccount, SearchCoverage } from '../shared/mail';

export function SearchCoveragePanel({ coverage, accounts, hasResults }: {
  coverage: SearchCoverage[];
  accounts: Map<string, MailAccount>;
  hasResults: boolean;
}) {
  const label = ({ accountId }: SearchCoverage) => {
    const account = accounts.get(accountId);
    return account ? `${account.name}（${account.email}）` : accountId;
  };
  const incomplete = coverage.filter((item) => item.error || item.notCheckedFolders.length > 0);
  const limited = coverage.filter((item) => item.limited);
  const checked = coverage.filter((item) => item.checkedFolders.length > 0).length;

  return (
    <div className="search-coverage">
      {incomplete.length > 0 && (
        <p className="coverage-warning" role="status">
          {checked || hasResults ? '部分结果。' : '搜索未覆盖任何文件夹。'}
          未完整检查 {incomplete.map(label).join('、')}。
        </p>
      )}
      {limited.length > 0 && <p className="coverage-warning">已达到每个账号 {searchLimit} 封的上限：{limited.map(label).join('、')}。</p>}
      <details>
        <summary>
          <span>查看搜索范围</span>
          <span className="coverage-count">{checked}/{coverage.length} 个账号有检查记录</span>
          <CaretDownIcon size={14} aria-hidden="true" />
        </summary>
        <ul>
          {coverage.map((item) => (
            <li key={item.accountId}>
              <strong>{label(item)}</strong>
              <p>已检查 {item.checkedFolders.join('、') || '无'}</p>
              {item.notCheckedFolders.length > 0 && <p>未检查 {item.notCheckedFolders.join('、')}</p>}
              {item.error && <p className="coverage-warning">{item.error}</p>}
            </li>
          ))}
        </ul>
      </details>
    </div>
  );
}
