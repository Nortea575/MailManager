const assert = require('node:assert/strict');
const { mkdtemp, readFile, rmdir, unlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const tls = require('node:tls');
const { startMailFixture } = require('./verify-imap.cjs');
const { InboxSync } = require('../dist/desktop/main/inbox-sync.js');
const { MailClient } = require('../dist/desktop/main/mail-client.js');
const { Workspace } = require('../dist/desktop/main/workspace.js');

const scope = 'https://www.googleapis.com/auth/gmail.modify';
const marker = 'fixture-dpapi:';
const legacyMarker = 'v10-fixture:';
const credentialStorage = {
  available: async () => true,
  encrypt: async value => Buffer.from(marker + value),
  decrypt: async ciphertext => {
    const encoded = ciphertext.toString();
    const migrate = !encoded.startsWith(marker);
    return { value: encoded.slice((migrate ? legacyMarker : marker).length), migrate };
  },
};

function account(id, provider, connection = null) {
  return { id, provider, email: `${id}@example.test`, name: id, connection, identity: null,
    status: 'ready', lastSyncAt: null, syncError: null };
}

function fixtureHeader(id, index) {
  return {
    id, folderId: 'INBOX', folder: '收件箱', subject: `ÉCOLE 大学 #${index}`,
    sender: { name: '项目组', address: 'archive@example.test' }, unread: true, hasAttachments: false,
    receivedAt: new Date(Date.UTC(2026, 0, 1) + index * 1000).toISOString(),
  };
}

function gmailMessage(id, labelIds, subject) {
  return { id, labelIds, internalDate: String(Date.UTC(2026, 4, 1)), payload: {
    mimeType: 'text/plain', headers: [{ name: 'From', value: 'Gmail Fixture <gmail@example.test>' }, { name: 'Subject', value: subject }],
  } };
}

async function verify() {
  const profile = await mkdtemp(join(tmpdir(), 'mailmanager-inbox-sync-'));
  const databasePath = join(profile, 'workspace.sqlite3');
  const fixture = await startMailFixture({ olderMessages: 203 });
  const currentCas = tls.getCACertificates('default');
  const originalFetch = global.fetch;
  tls.setDefaultCACertificates([...currentCas, await readFile(fixture.caPath, 'utf8')]);

  let workspace = new Workspace(profile, '4.1.0', credentialStorage);
  let service;
  let gmailMode = 'seed';
  const calls = [];
  const gmailMessages = new Map([['old', gmailMessage('old', ['INBOX', 'UNREAD'], '旧 Gmail 邮件')]]);
  global.fetch = async (input) => {
    const url = new URL(input);
    if (url.origin === 'https://oauth2.googleapis.com') return Response.json({ access_token: 'fixture-token' });
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    const path = url.pathname.replace('/gmail/v1/users/me/', '');
    calls.push(path);
    if (path === 'profile') return Response.json({ historyId: gmailMode === 'expired' ? '22' : '20' });
    if (path === 'messages') return Response.json({ messages: [...gmailMessages.values()]
      .filter(({ labelIds }) => labelIds.includes('INBOX')).map(({ id }) => ({ id })) });
    if (path === 'history') {
      assert.equal(url.searchParams.has('labelId'), false);
      if (gmailMode === 'expired') {
        assert.equal(url.searchParams.get('startHistoryId'), '21');
        return Response.json({}, { status: 404 });
      }
      if (gmailMode === 'changes') {
        assert.equal(url.searchParams.get('startHistoryId'), '20');
        if (url.searchParams.has('pageToken')) return Response.json({ historyId: '21', history: [
          { messagesAdded: [{ message: { id: 'new', labelIds: ['INBOX', 'UNREAD'] } }] },
        ] });
        return Response.json({ historyId: '21', nextPageToken: 'second', history: [
          { labelsRemoved: [{ message: { id: 'old' }, labelIds: ['INBOX'] }] },
        ] });
      }
      return Response.json({ historyId: url.searchParams.get('startHistoryId') });
    }
    assert.match(path, /^messages\//u);
    assert.doesNotMatch(url.searchParams.get('fields') ?? '', /\bdata\b/u);
    const message = gmailMessages.get(path.split('/')[1]);
    return message ? Response.json(message) : Response.json({}, { status: 404 });
  };

  try {
    await workspace.insertAccount(account('imap', 'custom', fixture.connection), JSON.stringify(fixture.credential));
    await workspace.insertAccount(account('gmail', 'gmail'), JSON.stringify({
      kind: 'oauth', clientId: 'fixture-client', state: JSON.stringify({ refreshToken: 'fixture-refresh', scope }),
    }));
    const clientId = JSON.stringify({ clientId: 'fixture-client' });
    await workspace.setCredential('oauth-client:gmail', clientId);
    await workspace.refreshInbox('imap', async (_state, onBatch) => {
      onBatch({ headers: [fixtureHeader('73:9', 1)] });
      return { cursor: { kind: 'imap', uidValidity: '73', uidNext: 10, exists: 1 }, replace: true, fullySynced: true };
    });
    workspace.close();

    const legacy = new DatabaseSync(databasePath);
    legacy.exec(`DROP TABLE inbox_cursors;
      CREATE TABLE inbox (account_id TEXT, id TEXT, received_at TEXT, header TEXT);`);
    legacy.prepare('INSERT INTO inbox VALUES (?, ?, ?, ?)').run('gmail', 'legacy', '2026-01-01T00:00:00.000Z', JSON.stringify(fixtureHeader('legacy', 0)));
    const writeLegacy = legacy.prepare('INSERT OR REPLACE INTO credentials VALUES (?, ?)');
    for (const key of ['system:dot-connection', 'system:dot-remote', 'system:dot-grant:imap', 'system:dot-connection-independent']) {
      writeLegacy.run(key, Buffer.from(marker + 'fixture-only'));
    }
    writeLegacy.run('oauth-client:gmail', Buffer.from(legacyMarker + clientId));
    legacy.close();

    workspace = new Workspace(profile, '5.0.0', credentialStorage);
    assert.equal(workspace.getMessage('gmail', 'INBOX', 'legacy').folderId, 'INBOX');
    assert.equal((await workspace.getState()).appVersion, '5.0.0');
    assert.equal(await workspace.getCredential('oauth-client:gmail'), clientId);
    for (const key of ['system:dot-connection', 'system:dot-remote', 'system:dot-grant:imap']) {
      assert.equal(await workspace.getCredential(key), undefined);
    }
    assert.equal(await workspace.getCredential('system:dot-connection-independent'), 'fixture-only');
    const readMigrated = new DatabaseSync(databasePath);
    assert.equal(Buffer.from(readMigrated.prepare('SELECT ciphertext FROM credentials WHERE account_id = ?')
      .get('oauth-client:gmail').ciphertext).toString(), marker + clientId);
    readMigrated.close();

    const client = new MailClient(workspace, {});
    let completeStartup;
    const startup = new Promise(resolve => { completeStartup = resolve; });
    const checked = new Set();
    service = new InboxSync(workspace, client, id => {
      checked.add(id);
      if (checked.size === 2) completeStartup();
    });
    service.start();
    await startup;
    assert.equal(client.getMessages('imap').total, 206);
    assert.equal(client.getMessages('imap').messages.length, 200);
    assert.equal(client.getMessages('imap', 'INBOX', 200).messages.length, 6);
    assert.equal(client.getFolders('imap')[0].fullySynced, true);
    assert.deepEqual(client.getMessages('gmail').messages.map(({ id }) => id), ['old']);

    const searchCount = fixture.searches.length;
    const headerFetches = fixture.headerFetches.length;
    calls.length = 0;
    fixture.messages[0].flags = '\\Seen';
    await service.check();
    assert.equal(fixture.searches.length, searchCount);
    assert.deepEqual(calls, ['history']);
    assert.equal(workspace.getMessage('imap', 'INBOX', '73:9').unread, false);
    assert.equal(fixture.headerFetches.length, headerFetches);

    const snapshot = client.getMessages('imap');
    const saved = workspace.getAccount('imap').lastSyncAt;
    const inbox = fixture.folders.get('INBOX');
    const next = inbox.nextUid++;
    inbox.messages.push({ ...inbox.messages[1], uid: next, date: new Date(), subject: '新收到的 IMAP 邮件', flags: '' });
    inbox.messages.shift();
    fixture.state.rejectSearch = true;
    gmailMode = 'changes';
    gmailMessages.get('old').labelIds = [];
    gmailMessages.set('new', gmailMessage('new', ['INBOX', 'UNREAD'], '新 Gmail 邮件'));
    gmailMessages.get('new').payload.headers = [
      { name: 'From', value: '=?UTF-8?B?5rWL6K+V?= <gmail@example.test>' },
      { name: 'Subject', value: '=?UTF-8?B?5pawIEdtYWlsIOmCruS7tg==?=' },
    ];
    await service.check();
    assert.deepEqual(client.getMessages('imap'), snapshot);
    assert.equal(workspace.getAccount('imap').lastSyncAt, saved);
    assert.equal(workspace.getAccount('imap').status, 'offline');
    assert.equal(workspace.getAccount('gmail').status, 'ready');
    assert.deepEqual(client.getMessages('gmail').messages.map(({ id }) => id), ['new']);
    assert.equal(client.getMessages('gmail').messages[0].subject, '新 Gmail 邮件');
    assert.deepEqual(client.getMessages('gmail').messages[0].sender, { name: '测试', address: 'gmail@example.test' });

    fixture.state.rejectSearch = false;
    gmailMode = 'expired';
    gmailMessages.delete('new');
    gmailMessages.set('recover', gmailMessage('recover', ['INBOX'], '恢复后的 Gmail 邮件'));
    await service.check();
    assert.equal(workspace.getAccount('imap').status, 'ready');
    assert.equal(client.getMessages('imap').messages[0].id, `73:${next}`);
    assert.equal(workspace.getMessage('imap', 'INBOX', '73:9'), undefined);
    assert.deepEqual(client.getMessages('gmail').messages.map(({ id }) => id), ['recover']);

    inbox.uidValidity = 74;
    await service.stop();
    await client.syncInbox('imap');
    assert.equal(client.getMessages('imap').messages[0].id, `74:${next}`);
    assert.equal(workspace.getMessage('imap', 'INBOX', `73:${next}`), undefined);

    inbox.omitUidNext = true;
    await workspace.insertAccount(account('new-account', 'custom', fixture.connection), JSON.stringify(fixture.credential));
    await client.syncInbox('new-account');
    assert.equal(client.getFolders('new-account')[0].fullySynced, false);
    assert.equal(client.getMessages('new-account').total, 200);
    for (let index = 0; index < 201; index++) {
      inbox.messages.push({ ...inbox.messages[0], uid: inbox.nextUid++, flags: '' });
    }
    const beforePartialDelta = fixture.headerFetches.length;
    await client.syncInbox('new-account');
    assert.equal(client.getMessages('new-account').total, 401);
    assert.equal(fixture.headerFetches.length - beforePartialDelta, 201);
    inbox.messages.splice(-201);
    await client.syncAccount('new-account', 'INBOX');
    assert.equal(client.getFolders('new-account')[0].fullySynced, true);
    assert.equal(client.getMessages('new-account').total, 206);

    const compatibilityDb = new DatabaseSync(databasePath);
    compatibilityDb.prepare('DELETE FROM inbox_cursors WHERE account_id = ?').run('imap');
    compatibilityDb.close();
    const legacyError = 'IMAP 服务器未返回有效的收件箱 UIDNEXT。';
    workspace.recordFolderFailure('imap', 'INBOX', legacyError);
    workspace.recordFailure('imap', 'offline', legacyError);
    const oldIndex = client.getMessages('imap');
    const oldSyncTime = workspace.getAccount('imap').lastSyncAt;
    fixture.state.rejectSearch = true;
    await assert.rejects(client.syncAccount('imap', 'INBOX'), { code: 'network' });
    assert.deepEqual(client.getMessages('imap'), oldIndex);
    assert.equal(workspace.getAccount('imap').lastSyncAt, oldSyncTime);
    fixture.state.rejectSearch = false;
    await client.syncAccount('imap', 'INBOX');
    assert.deepEqual(client.getMessages('imap'), oldIndex);
    assert.equal(client.getFolders('imap')[0].fullySynced, true);
    assert.equal(client.getFolders('imap')[0].syncError, undefined);
    assert.equal(workspace.getAccount('imap').status, 'ready');
    assert.equal(workspace.getAccount('imap').syncError, null);

    const beforeCompatibilityDelta = fixture.headerFetches.length;
    inbox.messages.splice(inbox.messages.findIndex(({ uid }) => uid === next), 1);
    await client.syncInbox('imap');
    assert.equal(workspace.getMessage('imap', 'INBOX', `74:${next}`), undefined);
    assert.equal(client.getMessages('imap').total, 205);
    assert.equal(fixture.headerFetches.length, beforeCompatibilityDelta);

    const newUid = inbox.nextUid++;
    inbox.messages[0].flags = '\\Seen';
    inbox.messages.push({ ...inbox.messages[0], uid: newUid, flags: '', date: new Date(), subject: '无 UIDNEXT 时收到的新邮件' });
    await client.syncInbox('imap');
    assert.deepEqual(fixture.headerFetches.slice(beforeCompatibilityDelta), [newUid]);
    assert.equal(workspace.getMessage('imap', 'INBOX', `74:${inbox.messages[0].uid}`).unread, false);
    assert.equal(workspace.getMessage('imap', 'INBOX', `74:${newUid}`).unread, true);

    const beforeValidityChange = client.getMessages('imap');
    inbox.uidValidity = 75;
    fixture.state.rejectSearch = true;
    await client.syncInbox('imap');
    assert.deepEqual(client.getMessages('imap'), beforeValidityChange);
    assert.equal(client.getFolders('imap')[0].fullySynced, true);
    assert.equal(workspace.getAccount('imap').status, 'offline');
    fixture.state.rejectSearch = false;
    await client.syncInbox('imap');
    assert.equal(workspace.getMessage('imap', 'INBOX', `74:${newUid}`), undefined);
    assert.equal(workspace.getMessage('imap', 'INBOX', `75:${newUid}`).unread, true);
    assert.equal(workspace.getAccount('imap').status, 'ready');

    inbox.omitUidNext = false;
    const advertisedUidNext = inbox.nextUid;
    inbox.nextUid = newUid;
    const beforeStaleUidNext = client.getMessages('imap');
    await client.syncInbox('imap');
    assert.deepEqual(client.getMessages('imap'), beforeStaleUidNext);
    await client.syncAccount('imap', 'INBOX');
    assert.deepEqual(client.getMessages('imap'), beforeStaleUidNext);
    inbox.nextUid = advertisedUidNext;
    inbox.omitUidNext = true;
    const template = inbox.messages[0];
    inbox.messages.length = 0;
    await client.syncInbox('imap');
    assert.equal(client.getMessages('imap').total, 0);
    inbox.omitUidNext = false;
    const afterEmpty = inbox.nextUid++;
    inbox.messages.push({ ...template, uid: afterEmpty, flags: '' });
    const realUidNext = inbox.nextUid;
    inbox.nextUid = 0;
    await client.syncInbox('imap');
    assert.deepEqual(client.getMessages('imap').messages.map(({ id }) => id), [`75:${afterEmpty}`]);
    inbox.nextUid = realUidNext;
    const beforeUidNextReturns = fixture.headerFetches.length;
    await client.syncInbox('imap');
    assert.equal(fixture.headerFetches.length, beforeUidNextReturns);
    const beforeFastPath = fixture.searches.length;
    await client.syncInbox('imap');
    assert.equal(fixture.searches.length, beforeFastPath);
    assert.equal(fixture.headerFetches.length, beforeUidNextReturns);
    assert.ok(!fixture.commands.includes('SELECT'));
    assert.equal(fixture.operations.length, 0);
    assert.equal(fixture.downloadedParts.length, 0);

    const count = 405;
    await workspace.refreshInbox('imap', async (state, onBatch) => {
      onBatch({ headers: Array.from({ length: count }, (_, index) => fixtureHeader(`fixture:${index}`, index)) });
      return { cursor: state.cursor, replace: true, fullySynced: true };
    });
    const filters = { read: 'unread', keyword: 'École archive@example.test 大学',
      since: fixtureHeader('', 1).receivedAt, before: fixtureHeader('', 403).receivedAt };
    const page = client.getMessages('imap', 'INBOX', 400, filters);
    assert.equal(page.total, 402);
    assert.deepEqual(page.messages.map(({ id }) => id), ['fixture:2', 'fixture:1']);
    assert.equal(client.getInboxMessageRefs('imap', filters).length, 402);
    console.log('Inbox sync, migration, failure recovery and filtered pagination verified.');
  } finally {
    await service?.stop();
    workspace.close();
    global.fetch = originalFetch;
    tls.setDefaultCACertificates(currentCas);
    await fixture.close();
    await unlink(databasePath);
    await rmdir(profile);
  }
}

verify().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
