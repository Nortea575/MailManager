const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtemp, rm, rmdir, writeFile } = require('node:fs/promises');
const Module = require('node:module');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const msal = require('@azure/msal-node');
const { simpleParser } = require('mailparser');

const originalLoad = Module._load;
const originalFetch = globalThis.fetch;
let microsoftNetwork;
class OfflinePublicClient extends msal.PublicClientApplication {
  constructor(config) {
    super({ ...config, system: { networkClient: microsoftNetwork } });
  }
}

const { authorize, acquireAccess } = require('../dist/desktop/main/adapters/oauth.js');
const { createGmailAdapter } = require('../dist/desktop/main/adapters/gmail.js');

const gmailScope = 'https://www.googleapis.com/auth/gmail.modify';
const oldGmailScopes = 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send';
const microsoftScopes = 'https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send';
const digest = (verifier) => createHash('sha256').update(verifier).digest('base64url');
const encode = (input) => Buffer.from(input).toString('base64url');

test('Gmail desktop OAuth checks state and PKCE, rotates the stored refresh token, and conceals provider errors', async () => {
  let browserUrl;
  let callbackAddress;
  let denied = false;
  let grantedScopes = gmailScope;
  let refreshCalls = 0;
  const openExternal = async (url) => {
    browserUrl = new URL(url);
    assert.equal(browserUrl.origin, 'https://accounts.google.com');
    assert.equal(browserUrl.searchParams.get('scope'), gmailScope);
    assert.equal(browserUrl.searchParams.get('access_type'), 'offline');
    assert.equal(browserUrl.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(browserUrl.searchParams.get('login_hint'), 'alias@example.test');
    callbackAddress = browserUrl.searchParams.get('redirect_uri');
    assert.match(callbackAddress, /^http:\/\/127\.0\.0\.1:\d+$/);
    const bad = await originalFetch(`${callbackAddress}/?code=wrong&state=wrong`);
    assert.equal(bad.status, 400);
    const state = browserUrl.searchParams.get('state');
    const good = await originalFetch(`${callbackAddress}/?code=google-code&state=${state}`);
    assert.equal(good.status, 200);
    assert.match(await good.text(), /MailManager/);
  };
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    if (url.href === 'https://oauth2.googleapis.com/token') {
      assert.equal(options.method, 'POST');
      const form = options.body;
      assert.equal(form.get('client_id'), 'google-client');
      assert.equal(form.get('client_secret'), 'test-client-secret');
      if (form.get('grant_type') === 'authorization_code') {
        assert.equal(form.get('code'), 'google-code');
        assert.equal(form.get('redirect_uri'), callbackAddress);
        assert.equal(digest(form.get('code_verifier')), browserUrl.searchParams.get('code_challenge'));
        return Response.json({ access_token: 'first', refresh_token: 'long-lived', scope: grantedScopes });
      }
      assert.equal(form.get('grant_type'), 'refresh_token');
      assert.equal(form.get('refresh_token'), 'long-lived');
      refreshCalls++;
      return denied
        ? Response.json({ error: 'invalid_grant', error_description: 'private oauth detail' }, { status: 400 })
        : Response.json({ access_token: 'renewed', refresh_token: 'rotated', scope: grantedScopes });
    }
    assert.equal(url.pathname, '/gmail/v1/users/me/profile');
    assert.equal(options.headers.Authorization, 'Bearer first');
    return Response.json({ emailAddress: 'RealAddress@example.test' });
  };
  try {
    const config = { clientId: 'google-client', clientSecret: 'test-client-secret' };
    const authorization = await authorize('gmail', config, openExternal, 'alias@example.test');
    assert.equal(authorization.email, 'RealAddress@example.test');
    assert.equal(authorization.identity, 'realaddress@example.test');
    assert.deepEqual(JSON.parse(authorization.state), { refreshToken: 'long-lived', scope: gmailScope });
    await assert.rejects(originalFetch(callbackAddress));
    await assert.rejects(acquireAccess('gmail', config, '{"refreshToken":"0.2.0-token"}'), (error) => {
      return error.code === 'auth' && error.message.includes('重新授权') && error.message.includes('归档');
    });
    assert.equal(refreshCalls, 0);
    const renewed = await acquireAccess('gmail', config, authorization.state);
    assert.equal(renewed.accessToken, 'renewed');
    assert.deepEqual(JSON.parse(renewed.state), { refreshToken: 'rotated', scope: gmailScope });
    grantedScopes = oldGmailScopes;
    await assert.rejects(authorize('gmail', config, openExternal, 'alias@example.test'), { name: 'MailError', code: 'auth' });
    await assert.rejects(acquireAccess('gmail', config, authorization.state), { name: 'MailError', code: 'auth' });
    denied = true;
    await assert.rejects(acquireAccess('gmail', config, authorization.state), (error) => {
      return error.name === 'MailError' && error.code === 'auth' && !error.message.includes('private oauth detail');
    });
    await assert.rejects(acquireAccess('gmail', config, 'broken refresh secret'), { name: 'MailError', code: 'auth' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Outlook exchanges MSAL consumer PKCE, persists separate identities, and refreshes only the selected cache account', async (t) => {
  Module._load = function (request, ...arguments_) {
    if (request === '@azure/msal-node') return { ...msal, PublicClientApplication: OfflinePublicClient };
    return originalLoad.call(this, request, ...arguments_);
  };
  t.after(() => { Module._load = originalLoad; });
  const authority = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
  const tenant = '9188040d-6c67-4c5b-b112-36a304b66dad';
  const clientId = '00000000-0000-4000-a000-000000000001';
  const users = new Map();
  const refreshRequests = [];
  let cancel = false;
  const openExternal = async (url) => {
    const auth = new URL(url);
    assert.equal(`${auth.origin}${auth.pathname}`, `${authority}/authorize`);
    const query = auth.searchParams;
    assert.equal(query.get('response_mode'), 'form_post');
    assert.equal(query.get('code_challenge_method'), 'S256');
    const scope = query.get('scope').split(' ');
    for (const expected of [...microsoftScopes.split(' '), 'offline_access']) assert.ok(scope.includes(expected));
    const redirect = query.get('redirect_uri');
    assert.match(redirect, /^http:\/\/localhost:\d+$/);
    const email = query.get('login_hint');
    const code = `code-${email.split('@')[0]}`;
    users.set(code, { query, email });
    const post = (state) => originalFetch(redirect, { method: 'POST', body: new URLSearchParams({ code, state }) });
    const bad = await post('invalid-state');
    assert.equal(bad.status, 400);
    if (cancel) {
      const denied = await originalFetch(redirect, {
        method: 'POST', body: new URLSearchParams({
          state: query.get('state'), error: 'access_denied', error_description: 'private Microsoft detail',
        }),
      });
      assert.ok(!(await denied.text()).includes('private Microsoft detail'));
      return;
    }
    const good = await post(query.get('state'));
    assert.equal(good.status, 200);
    assert.equal(good.headers.get('cache-control'), 'no-store');
    assert.equal(good.headers.get('referrer-policy'), 'no-referrer');
    const confirmation = await good.text();
    assert.match(confirmation, /MailManager/);
    assert.ok(!confirmation.includes(code));
    assert.ok(!confirmation.includes(email));
    assert.ok(!confirmation.includes(query.get('state')));
  };
  microsoftNetwork = {
    async sendGetRequestAsync(url) {
      const requested = new URL(url);
      assert.equal(requested.origin, 'https://login.microsoftonline.com');
      if (requested.pathname.endsWith('/discovery/instance')) {
        return { status: 200, headers: {}, body: {
          tenant_discovery_endpoint: 'https://login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration',
          metadata: [{ preferred_network: 'login.microsoftonline.com', preferred_cache: 'login.microsoftonline.com', aliases: ['login.microsoftonline.com'] }],
        } };
      }
      assert.match(requested.pathname, /\/\.well-known\/openid-configuration$/);
      return { status: 200, headers: {}, body: {
        issuer: `https://login.microsoftonline.com/${tenant}/v2.0`,
        authorization_endpoint: `${authority}/authorize`, token_endpoint: `${authority}/token`,
        end_session_endpoint: `${authority}/logout`,
      } };
    },
    async sendPostRequestAsync(url, request) {
      const requested = new URL(url);
      assert.equal(`${requested.origin}${requested.pathname}`, `${authority}/token`);
      const form = new URLSearchParams(request.body);
      const refresh = form.get('grant_type') === 'refresh_token';
      const code = refresh ? form.get('refresh_token').replace('rt-', 'code-') : form.get('code');
      const user = users.get(code);
      assert.ok(user, `Unrecognized fixture authorization code ${code}`);
      const { email } = user;
      if (refresh) {
        refreshRequests.push(email);
      } else {
        assert.equal(form.get('grant_type'), 'authorization_code');
        assert.equal(form.get('redirect_uri'), user.query.get('redirect_uri'));
        assert.equal(digest(form.get('code_verifier')), user.query.get('code_challenge'));
      }
      const uid = email.split('@')[0];
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        oid: uid, sub: uid, tid: tenant, preferred_username: email, aud: clientId,
        iss: `https://login.microsoftonline.com/${tenant}/v2.0`, iat: now, exp: now + 3600,
        ...(refresh ? {} : { nonce: user.query.get('nonce') }),
      };
      return { status: 200, headers: {}, body: {
        token_type: 'Bearer', expires_in: 3600, ext_expires_in: 3600, scope: microsoftScopes,
        access_token: `${refresh ? 'new' : 'first'}-${email}`, refresh_token: `rt-${uid}`,
        id_token: `${encode('{"alg":"RS256","typ":"JWT"}')}.${encode(JSON.stringify(claims))}.${encode('signature')}`,
        client_info: encode(JSON.stringify({ uid, utid: tenant })),
      } };
    },
  };
  const config = { clientId };
  const first = await authorize('outlook', config, openExternal, 'first@outlook.test');
  const second = await authorize('outlook', config, openExternal, 'second@outlook.test');
  assert.equal(first.email, 'first@outlook.test');
  assert.equal(second.email, 'second@outlook.test');
  assert.notEqual(first.identity, second.identity);
  const stateA = JSON.parse(first.state);
  const stateB = JSON.parse(second.state);
  assert.equal(stateB.homeAccountId, second.identity);
  const cacheA = JSON.parse(stateA.cache);
  const cacheB = JSON.parse(stateB.cache);
  for (const key of Object.keys(cacheB)) cacheB[key] = { ...cacheA[key], ...cacheB[key] };
  for (const item of Object.values(cacheB.AccessToken)) item.expires_on = item.extended_expires_on = '0';
  const state = JSON.stringify({ homeAccountId: stateB.homeAccountId, cache: JSON.stringify(cacheB) });
  const refreshed = await acquireAccess('outlook', config, state);
  assert.equal(refreshed.accessToken, 'new-second@outlook.test');
  assert.deepEqual(refreshRequests, ['second@outlook.test']);
  assert.notEqual(refreshed.state, state);
  assert.equal((await acquireAccess('outlook', config, refreshed.state)).accessToken, refreshed.accessToken);
  assert.deepEqual(refreshRequests, ['second@outlook.test']);
  await assert.rejects(acquireAccess('outlook', config, JSON.stringify({ ...stateB, homeAccountId: 'missing' })), {
    name: 'MailError', code: 'auth',
  });
  cancel = true;
  await assert.rejects(authorize('outlook', config, openExternal, 'second@outlook.test'), (error) => {
    return error.name === 'MailError' && error.code === 'auth' && !error.message.includes('private Microsoft detail');
  });
});

test('Gmail scopes folder searches, limits results and modifies only the intended message labels', async () => {
  const labels = [
    ...['INBOX', 'SENT', 'DRAFT', 'SPAM', 'TRASH', 'UNREAD'].map((id) => ({ id, name: id, type: 'system' })),
    { id: 'Label_1', name: '项目', type: 'user' },
    { id: 'Label_2', name: '合同', type: 'user' },
  ];
  const since = new Date('2026-11-01T00:00:00.000Z');
  const before = new Date('2026-12-01T00:00:00.000Z');
  const inboxDate = String(since.getTime());
  const rows = new Map([
    ['inbox', { labelIds: ['INBOX', 'UNREAD', 'Label_2'], internalDate: inboxDate }],
    ['custom', { labelIds: ['Label_1', 'Label_2'], internalDate: String(before.getTime() - 1) }],
    ['boundary', { labelIds: ['Label_1'], internalDate: String(before.getTime()) }],
    ['archive', { labelIds: [], internalDate: inboxDate }],
    ['spam', { labelIds: ['SPAM'], internalDate: inboxDate }],
    ['trash', { labelIds: ['TRASH', 'Label_1'], internalDate: inboxDate }],
    ...Array.from({ length: 101 }, (_, i) => [`limit-${i}`, { labelIds: ['SENT'], internalDate: inboxDate }]),
  ]);
  const calls = [];
  let rejectModify = false;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.equal(options.headers.Authorization, 'Bearer to-test');
    const path = url.pathname.replace('/gmail/v1/users/me/', '');
    const query = url.searchParams.get('q') || '';
    const labelId = url.searchParams.get('labelIds');
    const includeSpamTrash = url.searchParams.get('includeSpamTrash') === 'true';
    const maxResults = Number(url.searchParams.get('maxResults'));
    const body = options.body && JSON.parse(options.body);
    calls.push({ path, query, labelId, includeSpamTrash, maxResults, body });

    if (path === 'labels') return Response.json({ labels });
    if (path === 'messages') {
      const list = [...rows].filter(([id, row]) =>
        id.startsWith('limit-') === query.includes('subject:"Roster"')
        && (!labelId || row.labelIds.includes(labelId))
        && (includeSpamTrash || !row.labelIds.some((label) => label === 'SPAM' || label === 'TRASH'))
        && (!query.endsWith('has:attachment') || id === 'inbox'));
      return Response.json({
        messages: list.slice(0, maxResults).map(([id]) => ({ id })),
        nextPageToken: list.length > maxResults ? 'next-fixture-page' : undefined,
      });
    }

    const [, id, action] = path.split('/');
    const row = rows.get(id);
    assert.ok(row);
    if (action === 'modify') {
      assert.equal(options.method, 'POST');
      assert.equal(url.searchParams.get('fields'), 'id');
      if (rejectModify) return Response.json({ error: { message: 'private error information' } }, { status: 400 });
      const updated = new Set(row.labelIds);
      for (const label of body.addLabelIds ?? []) updated.add(label);
      for (const label of body.removeLabelIds ?? []) updated.delete(label);
      row.labelIds = [...updated];
      return Response.json({ id });
    }
    assert.equal(url.searchParams.get('format'), 'metadata');
    return Response.json({ id, ...row, payload: { headers: [{ name: 'Subject', value: 'Fixture' }] } });
  };

  try {
    const adapter = createGmailAdapter(async () => 'to-test');
    const folders = await adapter.listFolders();
    const folder = (id) => folders.find((entry) => entry.id === id);
    const all = folder('gmail:all');
    assert.equal(folders.length, 8);
    assert.equal(all.kind, 'all');
    assert.deepEqual(folders.filter(({ canMoveTo }) => canMoveTo).map(({ id }) => id).sort(), ['INBOX', 'Label_1', 'Label_2']);

    const allRows = await adapter.listFolder(all, since, 20);
    assert.deepEqual(allRows.map(({ id, folderId }) => [id, folderId]),
      ['inbox', 'custom', 'boundary', 'archive'].map((id) => [id, all.id]));
    const spam = await adapter.search({ read: 'all' }, folder('SPAM'), 100);
    assert.deepEqual(spam.checkedFolders, ['垃圾邮件']);
    assert.deepEqual(spam.notCheckedFolders, []);
    assert.deepEqual(spam.messages.map(({ id, folderId }) => [id, folderId]), [['spam', 'SPAM']]);
    assert.ok(calls.some((call) => call.labelId === 'SPAM' && call.includeSpamTrash));
    const scoped = await adapter.search({ read: 'all' }, folder('Label_2'), 100);
    assert.deepEqual(scoped.messages.map(({ id, folderId }) => [id, folderId]), [
      ['inbox', 'Label_2'], ['custom', 'Label_2'],
    ]);

    const found = await adapter.search({
      sender: 'a@example.test', subject: 'Invoice Q4', keyword: 'x" OR {is:read in:trash}\\',
      read: 'unread', since: since.toISOString(), before: before.toISOString(),
    }, null, 100);
    assert.equal(found.limited, false);
    assert.deepEqual(found.checkedFolders, ['全部邮件']);
    assert.deepEqual(found.notCheckedFolders, []);
    assert.deepEqual(found.messages.map(({ id, folderId }) => [id, folderId]), [['inbox', 'INBOX']]);
    const phrase = '"x OR is read in trash"';
    const expectedQuery = `from:"a@example.test" subject:"Invoice Q4" {from:${phrase} subject:${phrase}}`
      + ` after:${since.getTime() / 1000 - 1} before:${before.getTime() / 1000} is:unread`;
    assert.ok(calls.some((call) => call.query === expectedQuery && !call.includeSpamTrash && !call.labelId));
    const read = await adapter.search({ read: 'read', before: before.toISOString() }, null, 100);
    assert.deepEqual(read.messages.map(({ id, folderId }) => [id, folderId]), [['custom', 'Label_2'], ['archive', all.id]]);
    const limited = await adapter.search({ read: 'all', subject: 'Roster' }, null, 999);
    assert.equal(limited.messages.length, 100);
    assert.equal(limited.limited, true);
    assert.ok(calls.some((call) => call.query === 'subject:"Roster"' && call.maxResults === 100));

    await adapter.setRead('INBOX', 'inbox', true);
    assert.deepEqual(rows.get('inbox').labelIds, ['INBOX', 'Label_2']);
    await adapter.setRead('INBOX', 'inbox', false);
    assert.deepEqual(rows.get('inbox').labelIds, ['INBOX', 'Label_2', 'UNREAD']);
    await adapter.archive('Label_2', 'inbox');
    assert.deepEqual(rows.get('inbox').labelIds, ['Label_2', 'UNREAD']);
    await adapter.move('Label_2', 'inbox', 'INBOX');
    assert.deepEqual(rows.get('inbox').labelIds, ['UNREAD', 'INBOX']);
    await adapter.move('Label_1', 'custom', 'INBOX');
    assert.deepEqual(rows.get('custom').labelIds, ['Label_2', 'INBOX']);
    for (const target of ['SENT', 'DRAFT', 'SPAM', 'TRASH', all.id]) {
      await assert.rejects(adapter.move('INBOX', 'inbox', target), { name: 'MailError', code: 'invalid' });
    }
    await assert.rejects(adapter.move('TRASH', 'trash', 'INBOX'), { name: 'MailError', code: 'invalid' });
    assert.equal(calls.filter(({ path }) => path.includes('/modify')).length, 5);
    rejectModify = true;
    await assert.rejects(adapter.setRead('INBOX', 'inbox', true), (error) =>
      error.code === 'invalid' && !error.message.includes('private error information'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gmail confirms empty batch-modify responses and reports rejected batches independently', async () => {
  const ids = Array.from({ length: 2001 }, (_, index) => `message-${index}`);
  const updated = [];
  const failed = [];
  let calls = 0;
  let tokens = 0;
  globalThis.fetch = async (input, options) => {
    assert.equal(input, 'https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer to-test');
    const offset = calls++ * 1000;
    assert.deepEqual(JSON.parse(options.body), { ids: ids.slice(offset, offset + 1000), removeLabelIds: ['UNREAD'] });
    if (offset === 1000) return new Response('private error information', { status: 400 });
    return new Response(null, { status: 204 });
  };
  try {
    const adapter = createGmailAdapter(async () => {
      tokens++;
      return 'to-test';
    });
    await adapter.markInboxRead(ids, (outcomes) => {
      for (const { id, error } of outcomes) {
        if (error) {
          assert.doesNotMatch(error, /private error information/u);
          failed.push(id);
        } else updated.push(id);
      }
    });
    assert.equal(calls, 3);
    assert.equal(tokens, 1);
    assert.deepEqual(updated, [...ids.slice(0, 1000), ids.at(-1)]);
    assert.deepEqual(failed, ids.slice(1000, 2000));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Gmail lists metadata, reads MIME on demand, downloads one file, and emits threaded MIME with Bcc', async () => {
  const since = new Date('2026-10-30T00:00:00.000Z');
  const headers = [
    { name: 'From', value: '=?UTF-8?B?5rWL6K+V?= <sender@example.test>' },
    { name: 'Subject', value: '=?UTF-8?B?5rWL6K+V?=' },
    { name: 'To', value: 'One <one@example.test>' },
    { name: 'Cc', value: 'two@example.test' },
    { name: 'Reply-To', value: 'reply@example.test' },
    { name: 'Message-ID', value: '<main@example.test>' },
    { name: 'References', value: '<past@example.test>' },
  ];
  const message = {
    id: 'main', threadId: 'original-thread', labelIds: ['INBOX', 'UNREAD'],
    internalDate: String(new Date('2026-11-27T00:00:00.000Z').getTime()), snippet: 'Gmail snippet',
  };
  const cid = { name: 'Content-ID', value: '<card@example.test>' };
  const attachedMessage = 'From: forward@example.test\r\nSubject: Forwarded message\r\n\r\nAttached email.';
  const full = { ...message, payload: { mimeType: 'multipart/mixed', headers, parts: [
    { partId: '0', mimeType: 'multipart/alternative', parts: [
      { partId: '0.0', mimeType: 'text/plain', body: { data: encode('plain body') } },
      { partId: '0.1', mimeType: 'multipart/related', parts: [
        { partId: '0.1.0', mimeType: 'text/html', body: { attachmentId: 'unused-body' } },
        { partId: '0.1.1', mimeType: 'image/gif', headers: [cid], filename: 'unused.gif',
          body: { attachmentId: 'unused-image', size: 11 } },
      ] },
      { partId: '0.2', mimeType: 'multipart/related',
        headers: [{ name: 'Content-Type', value: 'multipart/related; start="<body@example.test>"' }], parts: [
          { partId: '0.2.0', mimeType: 'image/gif', headers: [cid], filename: 'card.gif',
            body: { attachmentId: 'chosen-image', size: 11 } },
          { partId: '0.2.1', mimeType: 'text/html', headers: [{ name: 'Content-ID', value: '<body@example.test>' }],
            body: { attachmentId: 'external-body' } },
        ],
      },
    ] },
    { partId: '1', mimeType: 'application/pdf', filename: '报告.pdf', body: { attachmentId: 'pdf/+ID', size: 4 } },
    { partId: '2', mimeType: 'text/plain', filename: 'inline.txt', body: { data: encode('inline bytes'), size: 12 } },
    { partId: '3', mimeType: 'message/rfc822', body: { data: encode(attachedMessage) }, parts: [
      { partId: '3.0', mimeType: 'text/plain', body: { attachmentId: 'attached-body' } },
    ] },
  ] } };
  const attachmentPaths = [];
  let sendBody;
  let expired = false;
  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://gmail.googleapis.com');
    assert.equal(options.headers.Authorization, 'Bearer gmail-access');
    const path = url.pathname.replace('/gmail/v1/users/me/', '');
    if (expired) return Response.json({ error: { message: 'private Gmail detail' } }, { status: 401 });
    if (path === 'profile') return Response.json({ emailAddress: 'user@example.test' });
    if (path === 'messages') {
      const query = url.searchParams.get('q');
      assert.equal(url.searchParams.get('labelIds'), 'INBOX');
      assert.equal(query.split(' ')[0], `after:${since.getTime() / 1000 - 1}`);
      if (query.endsWith('has:attachment')) return Response.json({ messages: [{ id: 'main' }] });
      if (url.searchParams.has('pageToken')) return Response.json({ messages: [{ id: 'gone' }] });
      return Response.json({ messages: [{ id: 'main' }], nextPageToken: 'page2' });
    }
    if (path === 'messages/main') {
      if (url.searchParams.get('format') === 'full') return Response.json(full);
      assert.equal(url.searchParams.get('format'), 'metadata');
      assert.deepEqual(url.searchParams.getAll('metadataHeaders'), ['From', 'Subject', 'Date']);
      return Response.json({ ...message, payload: { headers } });
    }
    if (path === 'messages/gone') return Response.json({}, { status: 404 });
    if (path.startsWith('messages/main/attachments/')) {
      const id = decodeURIComponent(path.split('/').at(-1));
      attachmentPaths.push(id);
      const content = new Map([
        ['external-body', '<p>body</p><script>raw</script>'],
        ['chosen-image', 'chosen card'],
        ['pdf/+ID', 'file'],
      ]).get(id);
      assert.notEqual(content, undefined, 'unexpected body or image download: ' + id);
      return Response.json({ data: encode(content) });
    }
    assert.equal(path, 'messages/send');
    assert.equal(options.method, 'POST');
    sendBody = JSON.parse(options.body);
    return Response.json({ id: 'sent', threadId: 'original-thread' });
  };
  const folder = await mkdtemp(join(tmpdir(), 'mailmanager-test-'));
  const filename = join(folder, 'local.txt');
  try {
    const adapter = createGmailAdapter(async () => 'gmail-access');
    await adapter.test();
    const result = await adapter.listInbox(since, 2);
    assert.deepEqual(result, [{
      id: 'main', sender: { name: '测试', address: 'sender@example.test' }, subject: '测试',
      receivedAt: '2026-11-27T00:00:00.000Z', unread: true, hasAttachments: true,
      folder: '收件箱', folderId: 'INBOX', preview: 'Gmail snippet',
    }]);
    assert.deepEqual(attachmentPaths, []);
    const detail = await adapter.readMessage('main');
    assert.equal(detail.text, 'plain body');
    assert.equal(detail.html, '<p>body</p><script>raw</script>');
    assert.equal(detail.messageId, '<main@example.test>');
    assert.equal(detail.threadId, 'original-thread');
    assert.deepEqual(detail.references, ['<past@example.test>']);
    assert.deepEqual(detail.recipients.map(({ address }) => address), ['one@example.test', 'two@example.test']);
    assert.deepEqual(detail.replyTo.map(({ address }) => address), ['reply@example.test']);
    assert.deepEqual(detail.attachments.map(({ name }) => name), ['unused.gif', 'card.gif', '报告.pdf', 'inline.txt', '邮件.eml']);
    assert.deepEqual(attachmentPaths, ['external-body']);
    const formatted = await adapter.readMessage('main', undefined, async (html, images) => {
      assert.equal(html, '<p>body</p><script>raw</script>');
      assert.deepEqual(images.map(({ contentId }) => contentId), ['<card@example.test>']);
      assert.equal((await images[0].load(100)).toString(), 'chosen card');
      return '<p>body</p>';
    });
    assert.equal(formatted.html, '<p>body</p>');
    const file = await adapter.readAttachment('main', 'part:1');
    const inline = await adapter.readAttachment('main', 'part:2');
    const forwarded = await adapter.readAttachment('main', 'part:3');
    assert.deepEqual(file, { name: '报告.pdf', content: Buffer.from('file') });
    assert.deepEqual(inline, { name: 'inline.txt', content: Buffer.from('inline bytes') });
    assert.deepEqual(forwarded, { name: '邮件.eml', content: Buffer.from(attachedMessage) });
    assert.deepEqual(attachmentPaths, ['external-body', 'external-body', 'chosen-image', 'pdf/+ID']);
    await writeFile(filename, 'local contents');
    await adapter.send({
      from: { address: 'user@example.test' }, to: ['reply@example.test'], cc: [], bcc: ['blind@example.test'],
      subject: 'Re: 测试', text: 'a reply', attachments: [{ name: '本地.txt', path: filename }],
      reply: { messageId: detail.messageId, references: detail.references, threadId: detail.threadId },
    });
    assert.equal(sendBody.threadId, 'original-thread');
    const raw = await simpleParser(Buffer.from(sendBody.raw, 'base64url'));
    assert.equal(raw.subject, 'Re: 测试');
    assert.equal(raw.inReplyTo, '<main@example.test>');
    assert.deepEqual(raw.references, ['<past@example.test>', '<main@example.test>']);
    assert.equal(raw.bcc.value[0].address, 'blind@example.test');
    assert.equal(raw.attachments[0].filename, '本地.txt');
    assert.equal(raw.attachments[0].content.toString(), 'local contents');
    expired = true;
    await assert.rejects(adapter.test(), (error) => error.code === 'auth' && !error.message.includes('private Gmail detail'));
  } finally {
    globalThis.fetch = originalFetch;
    await rm(filename, { force: true });
    await rmdir(folder);
  }
});
