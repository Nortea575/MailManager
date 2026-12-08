const assert = require('node:assert/strict');
const { mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { simpleParser } = require('mailparser');
const { _electron: electron } = require('playwright');
const { startMailFixture, historySubject, historySender } = require('./verify-imap.cjs');

const executablePath = resolve(process.argv[2] ?? 'out/MailManager-win32-x64/MailManager.exe');
const firstName = '收件测试';
const secondName = '第二个邮箱';
const renamed = '收件测试改名';

async function withApp(userData, caFile, use) {
  const app = await electron.launch({
    executablePath,
    args: ['--user-data-dir=' + userData],
    env: { ...process.env, NODE_EXTRA_CA_CERTS: caFile },
  });
  try {
    const metadata = await app.evaluate(({ app }) => ({
      packaged: app.isPackaged,
      archive: app.getAppPath(),
      userData: app.getPath('userData'),
    }));
    assert.equal(metadata.packaged, true);
    assert.match(metadata.archive, /[\\/]resources[\\/]app\.asar$/i);
    assert.equal(resolve(metadata.userData), userData);
    const page = await app.firstWindow();
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.getByRole('navigation', { name: '邮件视图' }).waitFor({ state: 'attached' });
    try {
      await use(page, app);
    } catch (error) {
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '验收现场.png'), scale: 'css' });
      }
      throw error;
    }
    assert.deepEqual(pageErrors, []);
  } finally {
    await app.close();
  }
}

function button(locator, name) {
  return locator.getByRole('button', { name, exact: typeof name === 'string' });
}

function accountDialog(page, name) {
  return page.getByRole('dialog', { name, exact: true });
}

async function addByUi(page, name, fixture) {
  if (await button(page, '管理账号').isVisible()) {
    await button(page, '管理账号').click();
    await button(accountDialog(page, '管理账号'), '添加账号').click();
  } else {
    await button(page, '添加账号').first().click();
  }
  const providers = accountDialog(page, '添加账号');
  for (const provider of ['QQ 邮箱', '网易 163 邮箱', '西交学生邮箱', 'Outlook', 'Gmail', '其他邮箱']) {
    assert.equal(await button(providers, provider).count(), 1);
  }
  await button(providers, '其他邮箱').click();
  const form = accountDialog(page, '连接邮箱');
  await form.getByLabel('账号名称', { exact: true }).fill(name);
  await form.getByLabel('邮箱地址', { exact: true }).fill(fixture.connection.username);
  await form.getByLabel('授权码或密码', { exact: true }).fill(fixture.credential.password);
  await form.getByLabel('SMTP 用户名（选填）').fill(fixture.connection.smtpUsername);
  await form.getByLabel('SMTP 密码（选填）').fill(fixture.credential.smtpPassword);
  for (const protocol of ['IMAP', 'SMTP']) {
    const server = fixture.connection[protocol.toLowerCase()];
    await form.getByLabel(protocol + ' 加密方式').selectOption(server.security);
    await form.getByLabel(protocol + ' 主机').fill(server.host);
    await form.getByLabel(protocol + ' 端口').fill(String(server.port));
  }
  await button(form, '连接邮箱').click();
  await form.waitFor({ state: 'hidden' });
  await button(page, fixture.messages[0].subject).waitFor();
}

async function manage(page, name) {
  await button(page, '管理账号').click();
  await button(accountDialog(page, '管理账号'), new RegExp('^设置 ' + name)).click();
}

async function chooseTheme(page, app, theme) {
  await button(page, '设置').click();
  const settings = accountDialog(page, '设置');
  const choice = button(settings, theme === 'light' ? '白昼' : '黑夜');
  await choice.click();
  await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, theme);
  assert.equal(await choice.getAttribute('aria-pressed'), 'true');
  assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), theme);
  await button(settings, '关闭窗口').click();
}

async function verify() {
  const base = await realpath(tmpdir());
  const temporary = await mkdtemp(join(base, 'mailmanager-package-'));
  const profile = join(temporary, 'profile');
  const caFile = join(temporary, 'ca.pem');
  const outgoing = join(temporary, '本机发件样本.txt');
  const saved = join(temporary, '本机收件样本.bin');
  const accountFixtures = [];
  try {
    const first = await startMailFixture({ username: 'first@example.test', subject: '第一账号收件测试',
      styledReading: true, olderMessages: 305 });
    accountFixtures.push(first);
    const second = await startMailFixture({ username: 'second@example.test', subject: '第二账号收件测试', smtpSecurity: 'tls' });
    accountFixtures.push(second);
    const ca = await Promise.all(accountFixtures.map(({ caPath }) => readFile(caPath)));
    await writeFile(caFile, Buffer.concat(ca));
    await writeFile(outgoing, '用于本机验证的附件');
    let firstId;
    let secondId;

    await withApp(profile, caFile, async (page, app) => {
      await button(page, '添加账号').first().waitFor();
      await page.getByText('连接你的第一个邮箱', { exact: true }).waitFor();
      assert.equal(await page.getByRole('switch', { name: '示例数据' }).count(), 0);
      assert.equal(await page.evaluate(() => 'setPreviewEnabled' in window.mailManager), false);
      const initial = await page.evaluate(() => window.mailManager.getWorkspace());
      const appVersion = await app.evaluate(({ app }) => app.getVersion());
      assert.deepEqual(initial, { appVersion, theme: 'dark', readingMode: 'html', closeToTray: false,
        credentialsAvailable: true, accounts: [], oauthConfigured: { gmail: false, outlook: false } });
      await chooseTheme(page, app, 'light');
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '空工作台.png') });
      }
      await addByUi(page, firstName, first);
      const syncAccountId = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts[0].id;
      const oldestSubject = '早期邮件 305';
      await page.waitForFunction(async ({ id, subject }) => {
        const folders = await window.mailManager.getFolders(id);
        const inbox = await window.mailManager.getMessages(id);
        return folders.ok && inbox.ok && inbox.value.some((entry) => entry.subject === subject) &&
          folders.value.some((folder) => folder.id === 'Projects' && folder.fullySynced);
      }, { id: syncAccountId, subject: oldestSubject });
      const storage = await page.evaluate(() => window.mailManager.getMailStorage());
      assert.equal(storage.ok, true);
      assert.ok(storage.value.databaseBytes > 0);
      const usage = storage.value.accounts.find((account) => account.accountId === syncAccountId);
      assert.equal(usage.source, 'indexed');
      assert.ok(usage.indexedMessages > 300 && usage.localIndexBytes > 0 && usage.mailBytes >= 305 * 900);
      await button(page, '设置').click();
      await button(accountDialog(page, '设置'), '查看占用空间').click();
      const space = accountDialog(page, '邮件占用空间');
      await space.getByText(firstName, { exact: true }).waitFor();
      await space.getByText('已同步邮件大小（估算）', { exact: true }).waitFor();
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '邮件占用空间.png'), scale: 'css' });
      }
      await button(space, '关闭窗口').click();
      await button(page, first.messages[0].subject).click();
      await page.getByRole('heading', { name: first.messages[0].subject }).waitFor();
      const reader = page.frameLocator('iframe[title="邮件正文"]');
      const htmlText = reader.getByText('本机邮件正文', { exact: true });
      await htmlText.waitFor();
      assert.equal(await htmlText.evaluate((element) => getComputedStyle(element.closest('td')).backgroundColor), 'rgb(212, 228, 255)');
      assert.equal(await reader.locator('#reader-fixture').evaluate((element) => element.style.minHeight), '');
      const image = await reader.getByRole('img', { name: '邮件内嵌图片' }).evaluate(async (element) => {
        await element.decode();
        return { local: element.src.startsWith('data:image/gif;'), width: element.naturalWidth };
      });
      assert.deepEqual(image, { local: true, width: 1 });
      await page.waitForFunction(() => {
        const frame = document.querySelector('iframe[title="邮件正文"]');
        const reader = document.querySelector('.reading-scroll');
        const documentScroll = frame?.contentDocument?.scrollingElement;
        return documentScroll && reader && frame.clientHeight > reader.clientHeight &&
          documentScroll.scrollHeight <= frame.clientHeight + 1;
      });
      await reader.getByText('长邮件正文结束', { exact: true }).scrollIntoViewIfNeeded();
      assert.ok(await page.locator('.reading-scroll').evaluate((element) => element.scrollTop) > 0);
      assert.equal(await htmlText.evaluate((element) => element.ownerDocument.scrollingElement.scrollTop), 0);
      assert.equal(await page.locator('.account-row').filter({ hasText: firstName }).locator('.connection-dot').count(), 0);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await htmlText.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '格式化邮件.png'), scale: 'css' });
      }
      await button(page, '查看纯文本').click();
      await page.getByText('café', { exact: true }).waitFor();
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '白昼工作台.png'), scale: 'css' });
      }

      await button(page, '设置').click();
      const settings = accountDialog(page, '设置');
      await settings.getByLabel('默认阅读格式', { exact: true }).selectOption('text');
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).readingMode === 'text');
      await settings.getByRole('checkbox', { name: '关闭窗口时最小化到系统托盘', exact: true }).check();
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).closeToTray);
      await button(settings, '关闭窗口').click();
      assert.equal(await app.evaluate(({ BrowserWindow }) => {
        const window = BrowserWindow.getAllWindows()[0];
        window.close();
        return window.isVisible();
      }), false);
      assert.equal(await app.evaluate(({ app, BrowserWindow }) => {
        app.emit('second-instance', {}, [], '');
        return BrowserWindow.getAllWindows()[0].isVisible();
      }), true);

      await app.evaluate(({ dialog }, paths) => {
        dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [paths.outgoing] });
        dialog.showSaveDialog = async () => ({ canceled: false, filePath: paths.saved });
      }, { outgoing, saved });
      await button(page, '保存附件 样本.bin').click();
      await page.getByText('已保存 样本.bin', { exact: true }).waitFor();
      assert.deepEqual(await readFile(saved), Buffer.from([0, 128, 255, 7]));

      await button(page, '回复').click();
      const reply = accountDialog(page, '回复邮件');
      assert.equal(await reply.getByLabel('收件人', { exact: true }).inputValue(), 'reply@example.test');
      await reply.getByLabel('正文', { exact: true }).fill('通过本机测试邮箱回复。');
      await button(reply, '添加附件').click();
      await reply.getByText('本机发件样本.txt', { exact: true }).waitFor();
      await button(reply, '检查发送信息').click();
      const confirmation = accountDialog(page, '确认发送邮件');
      assert.equal(first.received.length, 0);
      assert.match(await confirmation.innerText(), /first@example\.test/);
      assert.match(await confirmation.innerText(), /reply@example\.test/);
      await button(confirmation, '确认发送').click();
      await confirmation.waitFor({ state: 'hidden' });
      assert.equal(first.received.length, 1);
      const replied = await simpleParser(first.received[0].source);
      assert.equal(replied.subject, 'Re: ' + first.messages[0].subject);
      assert.match(replied.inReplyTo, /<message@example\.test>/);
      assert.match(replied.text, /通过本机测试邮箱回复/);
      assert.deepEqual(replied.attachments[0].content, await readFile(outgoing));

      await button(page, '标为已读').click();
      await button(page, '标为未读').waitFor();
      assert.match(first.folders.get('INBOX').messages.find(({ uid }) => uid === 9).flags, /\\Seen/);
      await button(page, '标为未读').click();
      await button(page, '标为已读').waitFor();
      assert.doesNotMatch(first.folders.get('INBOX').messages.find(({ uid }) => uid === 9).flags, /\\Seen/);

      await addByUi(page, secondName, second);
      assert.equal(await button(page, first.messages[0].subject).count(), 0);
      const liveAccounts = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts;
      firstId = liveAccounts.find((account) => account.name === firstName).id;
      secondId = liveAccounts.find((account) => account.name === secondName).id;
      assert.notEqual(firstId, secondId);

      await button(page, '写邮件').click();
      const compose = accountDialog(page, '写邮件');
      await compose.getByRole('combobox').selectOption(secondId);
      await compose.getByLabel('收件人', { exact: true }).fill('recipient@example.test');
      await compose.getByLabel('主题', { exact: true }).fill('本机发件验收');
      await compose.getByLabel('正文', { exact: true }).fill('通过第二账号发送。');
      await button(compose, '添加附件').click();
      await compose.getByText('本机发件样本.txt', { exact: true }).waitFor();
      await button(compose, '检查发送信息').click();
      assert.equal(second.received.length, 0);
      assert.match(await confirmation.innerText(), /second@example\.test/);
      assert.match(await confirmation.innerText(), /本机发件样本\.txt/);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '发送确认.png') });
      }
      await button(confirmation, '确认发送').click();
      await confirmation.waitFor({ state: 'hidden' });
      assert.equal(second.received.length, 1);
      assert.equal(first.received.length, 1);
      const sent = await simpleParser(second.received[0].source);
      assert.equal(sent.from.value[0].address, 'second@example.test');
      assert.equal(sent.subject, '本机发件验收');
      assert.deepEqual(sent.attachments[0].content, await readFile(outgoing));

      await manage(page, firstName);
      const accountSettings = page.getByRole('dialog');
      await accountSettings.getByLabel('账号名称', { exact: true }).fill(renamed);
      await button(accountSettings, '保存名称').click();
      await button(accountDialog(page, '管理账号'), new RegExp('^设置 ' + renamed)).click();
      await button(page.getByRole('dialog'), '重新授权').click();
      const reauthorize = accountDialog(page, '重新授权');
      await reauthorize.getByLabel('授权码或密码', { exact: true }).fill('invalid-fixture-password');
      await button(reauthorize, '重新连接').click();
      await reauthorize.getByText(/IMAP 身份验证失败/).waitFor();
      const unchanged = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts.find(({ id }) => id === firstId);
      assert.equal(unchanged.status, 'ready');
      await reauthorize.getByLabel('授权码或密码', { exact: true }).fill(first.credential.password);
      await reauthorize.getByLabel('SMTP 密码（选填）').fill(first.credential.smtpPassword);
      await button(reauthorize, '重新连接').click();
      await reauthorize.waitFor({ state: 'hidden' });
      const account = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts.find(({ id }) => id === firstId);
      assert.equal(account.name, renamed);
      assert.equal(account.status, 'ready');
    });

    const dbPath = join(profile, 'workspace.sqlite3');
    const persisted = new DatabaseSync(dbPath);
    try {
      assert.equal(persisted.prepare('SELECT COUNT(*) AS n FROM credentials').get().n, 2);
      assert.equal(persisted.prepare('SELECT COUNT(*) AS n FROM accounts').get().n, 2);
      const databaseBytes = await readFile(dbPath);
      assert.equal(databaseBytes.includes(first.credential.password), false);
      assert.equal(databaseBytes.includes(first.credential.smtpPassword), false);

      persisted.exec(`
        INSERT INTO preferences (key, enabled) VALUES ('previewEnabled', 1);
        CREATE TABLE inbox (
          account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
          id TEXT NOT NULL, received_at TEXT NOT NULL, header TEXT NOT NULL,
          PRIMARY KEY (account_id, id)
        ) STRICT
      `);
      const legacy = {
        id: '73:8', sender: { address: 'legacy@example.test' }, subject: '0.2.0 缓存迁移验收',
        receivedAt: new Date(Date.now() - 20 * 86_400_000).toISOString(), unread: false,
        hasAttachments: false, folder: 'INBOX',
      };
      persisted.prepare('INSERT INTO inbox (account_id, id, received_at, header) VALUES (?, ?, ?, ?)')
        .run(firstId, legacy.id, legacy.receivedAt, JSON.stringify(legacy));
    } finally {
      persisted.close();
    }

    await withApp(profile, caFile, async (page, app) => {
      await button(page, '管理账号').waitFor();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      const restoredSettings = await page.evaluate(() => window.mailManager.getWorkspace());
      assert.equal(restoredSettings.theme, 'light');
      assert.equal(restoredSettings.readingMode, 'text');
      assert.equal(restoredSettings.closeToTray, true);
      assert.equal(await app.evaluate(({ nativeTheme }) => nativeTheme.themeSource), 'light');
      await chooseTheme(page, app, 'dark');
      const loaded = await page.evaluate(() => window.mailManager.getMessages(null));
      assert.equal(loaded.ok, true);
      assert.ok(loaded.value.some(({ accountId }) => accountId === firstId));
      assert.ok(loaded.value.some(({ accountId }) => accountId === secondId));
      assert.ok(loaded.value.some((message) => message.accountId === firstId
        && message.folderId === 'INBOX' && message.subject === '0.2.0 缓存迁移验收'));
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '黑夜工作台.png'), scale: 'css' });
      }

      const archiveSubject = first.messages[0].subject;
      await button(page, archiveSubject).click();
      await page.getByRole('heading', { name: archiveSubject, exact: true }).waitFor();
      await page.getByText('café', { exact: true }).waitFor();
      await button(page, '查看格式化正文').waitFor();
      await button(page, '归档').click();
      await button(page, archiveSubject).waitFor({ state: 'hidden' });
      assert.ok(first.folders.get('Archive').messages.some(({ subject }) => subject === archiveSubject));
      assert.ok(!second.folders.get('Archive').messages.some(({ subject }) => subject === archiveSubject));

      const rail = page.getByRole('navigation', { name: '邮件视图' });
      await button(rail, new RegExp('^' + renamed)).click();
      await button(rail, 'Archive').click();
      await button(page, archiveSubject).waitFor();
      await button(rail, new RegExp('^' + secondName)).click();
      await button(rail, 'Projects').click();
      await button(page, 'Recent project update').waitFor();
      await button(page, historySubject).waitFor();

      const historyDate = second.folders.get('Projects').messages.find(({ subject }) => subject === historySubject).date;
      const historySecond = Math.floor(historyDate.getTime() / 1000) * 1000;
      const historic = await page.evaluate((filters) => window.mailManager.searchMail(filters), {
        accountId: secondId, folderId: 'Projects', sender: historySender, subject: historySubject,
        since: new Date(historySecond).toISOString(), before: new Date(historySecond + 5000).toISOString(), read: 'read',
      });
      assert.equal(historic.ok, true);
      assert.deepEqual(historic.value.messages.map(({ accountId, folderId, subject }) => [accountId, folderId, subject]),
        [[secondId, 'Projects', historySubject]]);
      assert.deepEqual(historic.value.coverage[0].checkedFolders, ['Projects']);

      await button(rail, '所有账号').click();
      first.state.failedFolders.add('Projects');
      await page.getByRole('searchbox', { name: '搜索邮件' }).fill(historySubject);
      await button(page, '搜索邮箱').click();
      await page.getByRole('heading', { name: '邮箱搜索结果', exact: true }).waitFor();
      await page.getByText(/未完整检查.*收件测试改名/).first().waitFor();
      assert.equal(await button(page, historySubject).count(), 1);
      await page.getByText('查看搜索范围', { exact: true }).click();
      await page.getByText(/未检查 Projects/).waitFor();
      await button(page, historySubject).click();
      await page.getByRole('heading', { name: historySubject, exact: true }).waitFor();
      await button(page, '移动到文件夹').click();
      const move = accountDialog(page, '移动到文件夹');
      await move.getByRole('combobox').selectOption('Archive');
      await button(move, '确认移动').click();
      await move.waitFor({ state: 'hidden' });
      assert.ok(second.folders.get('Archive').messages.some(({ subject }) => subject === historySubject));
      assert.ok(first.folders.get('Projects').messages.some(({ subject }) => subject === historySubject));
      await button(page, '返回本机结果').click();
      await page.getByRole('searchbox', { name: '搜索邮件' }).fill('');
      const projectCache = await page.evaluate((id) => window.mailManager.getMessages(id, 'Projects'), firstId);
      assert.ok(projectCache.ok && projectCache.value.some(({ subject }) => subject === historySubject));
      await button(page, '同步全部邮件').click();
      await page.getByText(/同步未覆盖全部目标文件夹.*收件测试改名/).waitFor();
      assert.deepEqual(await page.evaluate((id) => window.mailManager.getMessages(id, 'Projects'), firstId), projectCache);
      first.state.failedFolders.clear();

      for (const folder of first.folders.keys()) first.state.failedFolders.add(folder);
      await button(page, '同步全部邮件').click();
      await page.getByText(/当前未能检查.*收件测试改名/).first().waitFor();
      const state = await page.evaluate(() => window.mailManager.getWorkspace());
      assert.equal(state.accounts.find(({ id }) => id === firstId).status, 'offline');
      assert.equal(state.accounts.find(({ id }) => id === secondId).status, 'ready');
      assert.equal((await page.evaluate((id) => window.mailManager.getMessages(id), firstId)).ok, true);

      await manage(page, renamed);
      await button(page.getByRole('dialog'), '移除账号').click();
      await button(accountDialog(page, '移除账号'), '确认移除').click();
      await accountDialog(page, '移除账号').waitFor({ state: 'hidden' });
      const after = await page.evaluate(() => window.mailManager.getWorkspace());
      assert.deepEqual(after.accounts.map(({ id }) => id), [secondId]);
    });

    const after = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(after.prepare("SELECT 1 FROM preferences WHERE key = 'previewEnabled'").get(), undefined);
      assert.equal(after.prepare('SELECT 1 FROM credentials WHERE account_id = ?').get(firstId), undefined);
      assert.equal(after.prepare('SELECT 1 FROM mail_headers WHERE account_id = ?').get(firstId), undefined);
      assert.ok(after.prepare('SELECT 1 FROM credentials WHERE account_id = ?').get(secondId));
    } finally {
      after.close();
    }
    assert.equal(first.commands.some((command) => ['EXPUNGE', 'DELETE'].includes(command)), false);
    assert.ok(first.operations.some(({ command, folderId, uid }) => command === 'UID STORE' && folderId === 'INBOX' && uid === 9));
    assert.ok(second.operations.some(({ command, folderId, target }) => command === 'UID MOVE' && folderId === 'Projects' && target === 'Archive'));
    console.log('Packaged Windows UI, styled MIME and single scroll, tray preferences, full sync and storage, migration, two-account search, message actions, SMTP and DPAPI passed.');
  } finally {
    await Promise.all(accountFixtures.map((fixture) => fixture.close()));
    assert.equal(dirname(resolve(temporary)), base);
    await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
  }
}

verify().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
