import { ArrowLeftIcon } from '@phosphor-icons/react';
import { useEffect, useState } from 'react';
import type { MailStorageStats } from '../shared/mail';
import { fileSize, mailError, mailRequest } from './mail-ui';

const mailSizeLabel = {
  quota: '服务商用量 / 配额',
  indexed: '已同步邮件大小（估算）',
  unknown: '邮箱空间用量',
};

export function MailStorageSettings({ onBack }: { onBack: () => void }) {
  const [storage, setStorage] = useState<MailStorageStats>();
  const [error, setError] = useState('');
  const [retry, setRetry] = useState(0);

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
              <ul className="storage-accounts">
                {storage.accounts.map(({ accountId, name, email, indexedMessages, localIndexBytes, mailBytes, mailLimitBytes, source }) => (
                  <li key={accountId}>
                    <h4>{name}</h4>
                    <p className="form-hint">{email}</p>
                    <dl className="storage-breakdown">
                      <div className="storage-metric">
                        <dt>本机索引（估算）</dt>
                        <dd>{indexedMessages.toLocaleString('zh-CN')} 条 · {fileSize(localIndexBytes)}</dd>
                      </div>
                      <div className="storage-metric">
                        <dt>{source === 'quota' && mailLimitBytes === null ? '服务商用量' : mailSizeLabel[source]}</dt>
                        <dd>{mailBytes === null ? '未知' : fileSize(mailBytes)}
                          {source === 'quota' && mailLimitBytes !== null && ` / ${fileSize(mailLimitBytes)}`}
                        </dd>
                      </div>
                    </dl>
                    {source === 'indexed' && <p className="form-hint">估算仅涵盖已有大小记录的同步邮件。</p>}
                  </li>
                ))}
              </ul>
            </section>
          ) : <p className="form-hint">尚未添加邮箱账号。</p>}
        </>
      )}
    </div>
  );
}
