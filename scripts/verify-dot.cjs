const assert = require('node:assert/strict');
const { createHash, randomBytes } = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const { createServer } = require('node:https');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const tls = require('node:tls');
const { Webhook } = require('standardwebhooks');
const { startMailFixture } = require('./verify-imap.cjs');

const serverPath = resolve(process.argv[2] || 'dist/desktop/dot/server.js');
const { createDotServer, dotConfig } = require(serverPath);
const { defaultWebhookPost } = require(join(dirname(serverPath), 'webhook.js'));
const { DotStore } = require(join(dirname(serverPath), 'store.js'));
const googleScope = 'https://www.googleapis.com/auth/gmail.readonly';
const subject = '本机 Dot 提醒验收';
const listen = (server) => new Promise((done, fail) => {
  server.once('error', fail);
  server.listen(0, '127.0.0.1', () => done('https://127.0.0.1:' + server.address().port));
});
const close = (server) => new Promise((done) => server.close(done));

async function verify() {
  const { SignJWT, generateKeyPair, exportJWK } = await import('jose');
  const profile = await mkdtemp(join(tmpdir(), 'mailmanager-dot-verify-'));
  assert.equal(resolve(dirname(profile)), resolve(tmpdir()));
  const fixture = await startMailFixture({ subject });
  const database = join(profile, 'relay.sqlite');
  const cert = await readFile(fixture.caPath);
  const keyFile = join(dirname(fixture.caPath), 'key.pem');
  const key = await readFile(keyFile);
  const previousCas = tls.getCACertificates();
  tls.setDefaultCACertificates([...previousCas, cert.toString('utf8')]);
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const publicJwk = { ...await exportJWK(publicKey), kid: 'dot-test-kid', alg: 'ES256' };
  const issuerServer = createServer({ cert, key }, (req, res) => {
    assert.equal(req.url, '/jwks.json');
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ keys: [publicJwk] }));
  });
  const issuer = await listen(issuerServer);
  const managementToken = randomBytes(32).toString('base64url');
  const storageKey = randomBytes(32);
  const origin = 'https://mailmanager-dot.example.test';
  const resource = origin + '/mcp';
  const oauthMailbox = { id: 'gmail-fixture', provider: 'gmail', name: 'Gmail 验收', email: 'gmail@example.test' };
  const webhookSecret = 'whsec_' + randomBytes(32).toString('base64');
  const remote = 'https://webhook-receiver.example.test/mcp';
  const webhook = new Webhook(webhookSecret);
  const received = [];
  let failDelivery = true;
  const config = dotConfig({
    MAILMANAGER_DOT_ORIGIN: origin, MAILMANAGER_DOT_STORAGE_KEY: storageKey.toString('base64'),
    MAILMANAGER_DOT_MANAGEMENT_TOKEN: managementToken, MAILMANAGER_DOT_DATABASE: database,
    MAILMANAGER_DOT_OAUTH_ISSUER: issuer, MAILMANAGER_DOT_OAUTH_JWKS_URL: issuer + '/jwks.json',
    MAILMANAGER_DOT_OAUTH_SUBJECT: 'owner', MAILMANAGER_DOT_VERSION: '0.3.0',
    MAILMANAGER_DOT_TLS_CERT_FILE: fixture.caPath, MAILMANAGER_DOT_TLS_KEY_FILE: keyFile,
    MAILMANAGER_DOT_GMAIL_CLIENT_ID: 'fake-client-id', MAILMANAGER_DOT_GMAIL_CLIENT_SECRET: 'fake-client-secret',
  });
  const postWebhook = async (url, headers, body, verification) => {
    assert.equal(url.href, remote);
    const payload = webhook.verify(body, headers);
    assert.match(headers['X-MCP-Subscription-Id'], /^sub_/);
    if (verification) {
      assert.equal(payload.type, 'verification');
      return { status: 200, body: JSON.stringify({ challenge: payload.challenge }) };
    }
    assert.equal(headers['webhook-id'], payload.eventId);
    received.push(payload);
    return { status: failDelivery ? 503 : 200 };
  };
  const realFetch = globalThis.fetch;
  let activeVerifierChallenge;
  let codeExchanges = 0;
  globalThis.fetch = (input, init) => {
    const url = new URL(input);
    if (url.origin === 'https://oauth2.googleapis.com') {
      const grant = init.body;
      assert.equal(grant.get('grant_type'), 'authorization_code');
      assert.equal(grant.get('redirect_uri'), origin + '/oauth/gmail/callback');
      assert.equal(createHash('sha256').update(grant.get('code_verifier')).digest('base64url'), activeVerifierChallenge);
      codeExchanges++;
      return Promise.resolve(Response.json({ access_token: 'fake-access', refresh_token: 'fake-refresh-secret', scope: googleScope }));
    }
    if (url.origin === 'https://gmail.googleapis.com') {
      assert.match(url.pathname, /\/profile$/);
      return Promise.resolve(Response.json({ emailAddress: oauthMailbox.email }));
    }
    assert.equal(url.hostname, '127.0.0.1');
    return realFetch(input, init);
  };
  let service;
  const open = async () => {
    service = await createDotServer(config, postWebhook);
    return listen(service.server);
  };
  const stop = async () => {
    await close(service.server);
    service.store.close();
    service = undefined;
  };
  function adjust(sql) {
    const db = new DatabaseSync(database);
    try { db.exec(sql); } finally { db.close(); }
  }
  try {
    let endpoint = await open();
    const request = (path, method = 'GET', auth, value, extra = {}) => fetch(endpoint + path, {
      method,
      headers: { ...(auth && { authorization: 'Bearer ' + auth }),
        ...(value !== undefined && { 'content-type': 'application/json' }), ...extra },
      body: value === undefined ? undefined : JSON.stringify(value),
    });
    const token = ({ aud = resource, sub = 'owner', scope = 'mail.read', expiration = '5m', iss = issuer } = {}) =>
      new SignJWT({ scope }).setProtectedHeader({ alg: 'ES256', kid: publicJwk.kid }).setIssuer(iss)
        .setAudience(aud).setSubject(sub).setExpirationTime(expiration).sign(privateKey);
    const owner = await token();
    const rpc = (method, params = {}, auth = owner, extra) =>
      request('/mcp', 'POST', auth, { jsonrpc: '2.0', id: 1, method, params }, extra);
    const result = async (...args) => {
      const response = await rpc(...args);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.error, undefined);
      return body.result;
    };
    const tool = (name, arguments_ = {}) => result('tools/call', { name, arguments: arguments_ });

    assert.deepEqual(await (await request('/healthz')).json(), { status: 'ready', version: '0.3.0' });
    assert.deepEqual(await (await request('/.well-known/oauth-protected-resource/mcp')).json(), {
      resource, authorization_servers: [issuer], scopes_supported: ['mail.read'], bearer_methods_supported: ['header'],
    });
    const missing = await rpc('tools/list', {}, '');
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get('www-authenticate'), /resource_metadata=.*oauth-protected-resource\/mcp/);
    assert.equal((await rpc('tools/list', {}, managementToken)).status, 401);
    assert.equal((await request('/manage/state', 'GET', owner)).status, 401);
    for (const auth of [await token({ aud: origin }), await token({ sub: 'another' }), await token({ expiration: '-1s' }), await token({ iss: origin })]) {
      assert.equal((await rpc('tools/list', {}, auth)).status, 401);
    }
    assert.equal((await rpc('tools/list', {}, await token({ scope: 'mail.write' }))).status, 403);
    assert.equal((await rpc('tools/list', {}, owner, { origin: 'https://foreign.example.test' })).status, 403);
    assert.match((await result('initialize', { protocolVersion: '2025-03-26' })).protocolVersion, /^2025-03-26$/);
    const modernMeta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {} };
    const discover = await result('server/discover', { _meta: modernMeta }, owner,
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'server/discover' });
    assert.deepEqual(discover.capabilities, { events: {}, tools: {} });
    assert.equal(discover.resultType, 'complete');
    const mismatched = await rpc('tools/list', { _meta: modernMeta }, owner,
      { 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/call' });
    assert.equal(mismatched.status, 400);
    assert.equal((await mismatched.json()).error.code, -32020);
    assert.deepEqual((await result('tools/list')).tools.map(({ name }) => name), ['list_mail_accounts', 'search_mail', 'read_mail']);
    assert.equal((await result('events/list')).events[0].name, 'mail.check');
    assert.deepEqual((await tool('list_mail_accounts')).structuredContent.accounts, []);

    const grant = { id: 'imap-fixture', provider: 'custom', name: 'IMAP 验收', email: fixture.connection.username,
      kind: 'imap', server: fixture.connection.imap, username: fixture.connection.username, password: fixture.credential.password };
    assert.equal((await request('/manage/accounts/imap-fixture', 'PUT', managementToken, { ...grant, smtp: {} })).status, 400);
    assert.equal((await request('/manage/accounts/imap-fixture', 'PUT', managementToken, grant)).status, 204);
    const authorization = async () => {
      const response = await request('/manage/authorize/gmail-fixture', 'POST', managementToken, oauthMailbox);
      assert.equal(response.status, 200);
      const url = new URL((await response.json()).url);
      assert.equal(url.searchParams.get('scope'), googleScope);
      assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
      activeVerifierChallenge = url.searchParams.get('code_challenge');
      return '/oauth/gmail/callback?code=fixture&state=' + url.searchParams.get('state');
    };
    const cancelled = await authorization();
    assert.deepEqual((await (await request('/manage/state', 'GET', managementToken)).json()).pending, ['gmail-fixture']);
    assert.equal((await request('/manage/accounts/gmail-fixture', 'DELETE', managementToken)).status, 204);
    assert.equal((await request(cancelled)).status, 400);
    assert.equal(codeExchanges, 0);
    const completed = await authorization();
    assert.equal((await request(completed)).status, 200);
    assert.equal((await request(completed)).status, 400);
    assert.equal(codeExchanges, 1);
    const shared = (await (await request('/manage/state', 'GET', managementToken)).json()).shared;
    assert.deepEqual(shared.map(({ id }) => id), ['gmail-fixture', 'imap-fixture']);
    assert.ok(shared.every((mailbox) => Object.keys(mailbox).length === 4));

    const search = (await tool('search_mail', { accountId: grant.id, folderId: 'INBOX', subject })).structuredContent;
    assert.equal(search.messages[0].subject, subject);
    assert.deepEqual(search.coverage[0].checkedFolders, ['收件箱']);
    const match = search.messages[0];
    const reference = { accountId: grant.id, folderId: match.folderId, messageId: match.messageId };
    const mail = (await tool('read_mail', reference)).structuredContent;
    assert.equal(mail.text.trim(), 'café');
    assert.equal(mail.contentIsUntrusted, true);
    assert.equal(mail.attachments.length, 1);
    assert.ok(!fixture.operations.some(({ command }) => /STORE|MOVE|EXPUNGE|DELETE/.test(command)));
    assert.equal(fixture.received.length, 0);
    assert.equal((await tool('read_mail', { ...reference, accountId: 'unshared' })).isError, true);
    assert.equal((await tool('search_mail', { accountId: 'unshared' })).structuredContent.coverage[0].limited, false);

    const watch = {
      name: 'mail.check', arguments: { accountIds: [grant.id], intervalMinutes: 120, subject },
      delivery: { mode: 'webhook', url: remote, secret: webhookSecret },
    };
    for (const privateUrl of ['http://example.test', 'https://127.1', 'https://[::ffff:127.0.0.1]']) {
      const response = await rpc('events/subscribe', { ...watch, delivery: { ...watch.delivery, url: privateUrl } });
      assert.equal((await response.json()).error.code, -32015);
    }
    await assert.rejects(defaultWebhookPost(new URL('https://localhost'), {}, '{}', true),
      { reason: 'disallowed_address' });
    const registration = await result('events/subscribe', watch);
    const refreshed = await result('events/subscribe', { ...watch, arguments: { subject, intervalMinutes: 120, accountIds: [grant.id] } });
    assert.equal(registration.id, refreshed.id);
    await service.events.tick();
    assert.equal(received.length, 1);
    assert.deepEqual(Object.keys(received[0].data.matches[0]), ['accountId', 'folderId', 'messageId', 'receivedAt']);
    assert.equal(received[0].data.matches[0].accountId, grant.id);
    assert.ok(!JSON.stringify(received[0]).includes('café'));
    const eventId = received[0].eventId;
    await stop();
    await assert.rejects(async () => new DotStore(database, randomBytes(32)), /storage key/);
    endpoint = await open();
    assert.deepEqual((await tool('list_mail_accounts')).structuredContent.accounts.map(({ id }) => id), ['gmail-fixture', 'imap-fixture']);
    const saved = await readFile(database);
    for (const secret of [grant.password, 'fake-refresh-secret', webhookSecret]) assert.equal(saved.includes(secret), false);

    failDelivery = false;
    adjust('UPDATE deliveries SET due = 0; UPDATE subscriptions SET due = 0');
    await service.events.tick();
    assert.equal(received.length, 2);
    assert.equal(received[1].eventId, eventId);
    fixture.state.rejectSearch = true;
    adjust('UPDATE subscriptions SET due = 0');
    await service.events.tick();
    assert.equal(received.length, 3);
    assert.deepEqual(received[2].data.matches, []);
    assert.equal(received[2].data.coverage[0].accountId, grant.id);
    assert.ok(received[2].data.coverage[0].error);
    adjust('UPDATE subscriptions SET due = 0');
    await service.events.tick();
    assert.equal(received.length, 3);
    const unwatch = { ...watch, delivery: { mode: 'webhook', url: remote } };
    assert.deepEqual(await result('events/unsubscribe', unwatch), {});
    assert.deepEqual(await result('events/unsubscribe', unwatch), {});
    assert.equal((await request('/manage/accounts/imap-fixture', 'DELETE', managementToken)).status, 204);
    assert.equal((await tool('read_mail', reference)).isError, true);
    console.log('Dot TLS, JWT scope and identity, OAuth PKCE/revocation, IMAP read-only, webhook SSRF/signatures/retries/deduplication, and encrypted persistence verified.');
  } finally {
    globalThis.fetch = realFetch;
    if (service) await stop();
    await close(issuerServer);
    tls.setDefaultCACertificates(previousCas);
    await fixture.close();
    await rm(profile, { recursive: true, force: true });
  }
}

verify().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
