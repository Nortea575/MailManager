import { ArrowLeftIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { MailStorageStats } from '../shared/mail';
import { fileSize, mailError, mailRequest } from './mail-ui';

const mailSizeLabel = {
  quota: '服务商用量 / 配额',
  indexed: '已同步邮件大小（估算）',
  unknown: '邮箱空间用量',
};
const percentage = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });

export function MailStorageSettings({ onBack }: { onBack: () => void }) {
  const [storage, setStorage] = useState<MailStorageStats>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);
  const [scope, setScope] = useState<'local' | 'mailbox'>('local');
  const local = scope === 'local';
  const totalIndexBytes = storage?.accounts.reduce((sum, account) => sum + account.localIndexBytes, 0) ?? 0;

  useEffect(() => {
    let active = true;
    void mailRequest(window.mailManager.getMailStorage()).then((result) => {
      if (active) setStorage(result);
    }).catch((cause: unknown) => {
      if (active) setError(mailError(cause, '无法读取邮件占用空间，请重试。'));
    });
    return () => { active = false; };
  }, [retry]);

  return (
    <div className="dialog-body">
      <button type="button" className="quiet-button" onClick={onBack}>
        <ArrowLeftIcon size={16} aria-hidden="true" />返回设置
      </button>
      {error ? (
        <>
          <p className="form-error" role="alert">{error}</p>
          <button type="button" className="quiet-button" onClick={() => {
            setError('');
            setRetry(retry + 1);
          }}>重试</button>
        </>
      ) : !storage ? <p className="form-hint" role="status">正在读取邮件占用空间…</p> : (
        <>
          <section aria-labelledby="local-database-size">
            <div className="storage-metric">
              <h3 className="preferences-label" id="local-database-size">本机数据库</h3>
              <strong>{fileSize(storage.databaseBytes)}</strong>
            </div>
            <p className="form-hint">包含邮件索引和应用设置。邮件正文和附件按需读取。</p>
          </section>
          {storage.accounts.length > 0 ? (
            <section aria-labelledby="account-storage-list">
              <h3 className="preferences-label" id="account-storage-list">各邮箱账号</h3>
              <div className="read-filter" role="group" aria-label="占用范围">
                <button type="button" aria-pressed={local} onClick={() => setScope('local')}>本机索引</button>
                <button type="button" aria-pressed={!local} onClick={() => setScope('mailbox')}>邮箱用量</button>
              </div>
              <p className="form-hint">{local ? '占比以全部账号的本机索引为基准。' : '进度条以邮箱服务商提供的配额为基准。'}</p>
              <ul className="storage-accounts">
                {storage.accounts.map(({ accountId, name, email, indexedMessages, localIndexBytes, mailBytes, mailLimitBytes, source }) => {
                  const used = local ? localIndexBytes : mailBytes;
                  const limit = local ? totalIndexBytes : source === 'quota' ? mailLimitBytes : null;
                  const value = used === null ? '未知' : fileSize(used);
                  const ratio = used !== null && limit !== null && limit > 0 ? percentage.format(used / limit) : null;
                  const detail = local ? `${indexedMessages.toLocaleString('zh-CN')} 封已索引`
                    : source === 'quota' && limit === null ? '服务商用量' : mailSizeLabel[source];

                  return <li key={accountId}>
                    <div className="storage-metric">
                      <h4>{name}</h4>
                      <strong>{value}{!local && limit !== null && ` / ${fileSize(limit)}`}</strong>
                    </div>
                    <div className="storage-metric storage-account-meta"><span>{email}</span><span>{detail}</span></div>
                    {ratio !== null && used !== null && limit !== null && (
                      <div className="storage-meter">
                        <progress aria-label={`${name} ${local ? '本机索引占比' : '邮箱配额用量'}`}
                          aria-valuetext={ratio} max={limit} value={Math.min(used, limit)} />
                        <span aria-hidden="true">{ratio}</span>
                      </div>
                    )}
                  </li>;
                })}
              </ul>
            </section>
          ) : <p className="form-hint">尚未添加邮箱账号。</p>}
        </>
      )}
    </div>
  );
}
