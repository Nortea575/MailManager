const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdir, mkdtemp, readFile, realpath, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { setTimeout: delay } = require('node:timers/promises');
const { simpleParser } = require('mailparser');
const { chromium } = require('playwright');
const { startMailFixture, historySubject, historySender, styledWebAddress } = require('./verify-imap.cjs');

const executablePath = resolve(process.argv[2] ?? 'out/MailManager-win32-x64/MailManager.exe');
const firstName = '收件测试';
const secondName = '第二个邮箱';
const renamed = '收件测试改名';

async function until(check, description) {
  const deadline = Date.now() + 15_000;
  do {
    const result = await check();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error(description);
}

function windowSignal(handle, message = 0, parameter = 0) {
  const command = `
$ProgressPreference = 'SilentlyContinue'
Add-Type 'using System; using System.Runtime.InteropServices; public class FixtureWindow {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, UIntPtr parameter, IntPtr value);
}'
$fixtureHandle = [IntPtr]${handle}
if (${message} -ne 0) { [FixtureWindow]::PostMessage($fixtureHandle, ${message}, [UIntPtr]::new([uint32]${parameter}), [IntPtr]::Zero) }
else { [FixtureWindow]::IsWindowVisible($fixtureHandle) }
`;
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true,
  }).trim() === 'True';
}

async function withApp(userData, caFile, use) {
  const portServer = createServer();
  portServer.listen(0, '127.0.0.1');
  await once(portServer, 'listening');
  const port = portServer.address().port;
  await new Promise(resolve => portServer.close(resolve));
  const env = { ...process.env, NODE_EXTRA_CA_CERTS: caFile,
    MAILMANAGER_TEST_PROFILE: userData, MAILMANAGER_TEST_CDP_PORT: String(port) };
  const child = spawn(executablePath, [], { env, stdio: 'ignore' });
  const exited = once(child, 'exit');
  let browser;
  try {
    const address = `http://127.0.0.1:${port}`;
    await until(async () => {
      if (child.exitCode !== null) throw new Error(`The Windows host exited during startup (${child.exitCode}).`);
      return (await fetch(address + '/json/version').catch(() => null))?.ok;
    }, 'WebView2 fixture debug port did not open.');
    browser = await chromium.connectOverCDP(address);
    const context = browser.contexts()[0];
    const page = await until(() => context.pages().find(candidate =>
      candidate.url() === 'https://app.mailmanager.local/index.html'), 'The local WebView2 workspace did not open.');
    const pageErrors = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    await page.addInitScript(() => {
      if (window !== window.top) return;
      let mailManager;
      window.fixtureMessageReads = [];
      Object.defineProperty(window, 'mailManager', {
        configurable: true,
        get: () => mailManager,
        set: (bridge) => {
          const getMessage = bridge.getMessage;
          bridge.getMessage = (...args) => {
            window.fixtureMessageReads.push(args);
            return getMessage(...args);
          };
          mailManager = bridge;
        },
      });
    });
    await page.reload();
    await page.locator('.mail-list').waitFor();
    await page.setViewportSize({ width: 1360, height: 820 });
    try {
      await use(page, { pid: child.pid, env });
    } catch (error) {
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '验收现场.png'), scale: 'css' });
      }
      throw error;
    }
    assert.deepEqual(pageErrors, []);
  } finally {
    await browser?.close();
    if (child.exitCode === null) child.kill();
    await exited;
  }
}

function button(locator, name) {
  return locator.getByRole('button', { name, exact: typeof name === 'string' });
}

function accountDialog(page, name) {
  return page.getByRole('dialog', { name, exact: true });
}

function openedMailLinks(profile, count) {
  return until(async () => {
    const text = await readFile(join(profile, 'opened-links.txt'), 'utf8').catch(() => '');
    const links = text.trim().split(/\r?\n/).filter(Boolean);
    return links.length >= count ? links : null;
  }, 'The expected links did not reach the Windows host.');
}

async function openAccounts(page) {
  const trigger = button(page, '切换邮箱');
  if (await trigger.getAttribute('aria-expanded') !== 'true') await trigger.click();
  const navigation = page.getByRole('navigation', { name: '邮箱账号', exact: true });
  await navigation.waitFor();
  return navigation;
}

async function assertListOnly(page, detailRequests) {
  assert.equal(await page.locator('.reading-pane, .message-row[aria-current]').count(), 0);
  assert.equal(await page.evaluate(() => window.fixtureMessageReads.length), detailRequests);
}

async function addByUi(page, name, fixture) {
  await button(await openAccounts(page), '添加账号').click();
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
  await button(await openAccounts(page), '管理账号').click();
  await button(accountDialog(page, '管理账号'), new RegExp('^设置 ' + name)).click();
}

async function chooseTheme(page, theme) {
  const trigger = button(page, '外观');
  await trigger.click();
  const appearance = accountDialog(page, '外观');
  const choice = appearance.getByRole('radio', { name: theme === 'light' ? '白昼' : '黑夜', exact: true });
  await choice.click();
  await page.waitForFunction((expected) => document.documentElement.dataset.theme === expected, theme);
  assert.equal(await choice.isChecked(), true);
  assert.equal(await page.evaluate(async () => (await window.mailManager.getWorkspace()).theme), theme);
  await trigger.click();
  await appearance.waitFor({ state: 'hidden' });
}

async function verify() {
  const base = await realpath(tmpdir());
  const temporary = await mkdtemp(join(base, 'mailmanager-package-'));
  const profile = join(temporary, 'profile');
  const caFile = join(temporary, 'ca.pem');
  const outgoing = join(profile, 'pick-attachment.txt');
  const saved = join(profile, 'saved-attachment', '样本.bin');
  const accountFixtures = [];
  try {
    const first = await startMailFixture({ username: 'first@example.test', subject: '第一账号收件测试',
      omitUidNext: true, styledReading: true, olderMessages: 305, olderUnreadMessages: 205 });
    accountFixtures.push(first);
    const second = await startMailFixture({ username: 'second@example.test', subject: '第二账号收件测试', smtpSecurity: 'tls', quota: [256, 1024] });
    accountFixtures.push(second);
    const ca = await Promise.all(accountFixtures.map(({ caPath }) => readFile(caPath)));
    await writeFile(caFile, Buffer.concat(ca));
    await mkdir(profile);
    await writeFile(outgoing, '用于本机验证的附件');
    let firstId;
    let secondId;
    let paneWidths;

    await withApp(profile, caFile, async (page, app) => {
      await button(page, '添加账号').first().waitFor();
      await page.getByText('连接你的第一个邮箱', { exact: true }).waitFor();
      assert.equal(await page.getByRole('switch', { name: '示例数据' }).count(), 0);
      assert.equal(await page.evaluate(() => 'setPreviewEnabled' in window.mailManager), false);
      const initial = await page.evaluate(() => window.mailManager.getWorkspace());
      const { version: appVersion } = require('../package.json');
      assert.deepEqual(initial, { appVersion, theme: 'dark', performanceMode: false, readingMode: 'html', closeToTray: false, accountGrouping: 'provider',
        paneWidths: { sidebarWidth: 224, listWidth: 396 }, credentialsAvailable: true, accounts: [], oauthConfigured: { gmail: false, outlook: false } });
      await chooseTheme(page, 'light');
      await page.waitForFunction(() => document.documentElement.dataset.performanceMode === 'false');
      await assertListOnly(page, 0);
      assert.equal(await page.getByRole('separator').count(), 0);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '空工作台.png') });
      }
      await addByUi(page, firstName, first);
      const syncAccountId = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts[0].id;
      const oldestSubject = '早期邮件 305';
      await page.waitForFunction(async ({ id, subject }) => {
        const folders = await window.mailManager.getFolders(id);
        const inbox = await window.mailManager.getMessages(id, 'INBOX', 200);
        return folders.ok && inbox.ok && inbox.value.messages.some((entry) => entry.subject === subject) &&
          folders.value.some((folder) => folder.id === 'Projects' && folder.fullySynced);
      }, { id: syncAccountId, subject: oldestSubject });
      const list = page.locator('.mail-list');
      const readerPane = page.getByRole('region', { name: '邮件阅读区', exact: true });
      const listSplitter = page.getByRole('separator', { name: '调整邮件列表宽度', exact: true });
      const scroller = list.locator('.list-scroll');
      const listWidth = (await list.boundingBox()).width;
      assert.ok(Math.abs(listWidth - (await page.locator('.workspace').boundingBox()).width) < 1);
      assert.equal(await listSplitter.count(), 0);
      assert.match(await button(page, '切换邮箱').innerText(), /收件测试/u);
      assert.equal(await page.getByRole('navigation', { name: '邮箱账号' }).count(), 0);
      await assertListOnly(page, 0);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '全宽收件箱.png'), scale: 'css' });
      }

      const oldest = button(list, oldestSubject);
      const search = page.getByRole('searchbox', { name: '搜索邮件' });
      await search.fill(oldestSubject);
      await oldest.waitFor();
      await assertListOnly(page, 0);
      await search.fill('');
      await button(list, '加载更多').click();
      await oldest.waitFor();
      await assertListOnly(page, 0);
      const interiorSubject = '早期邮件 285';
      const interior = button(list, interiorSubject);
      await interior.scrollIntoViewIfNeeded();
      const beforeDesktop = await scroller.evaluate((element) => element.scrollTop);
      assert.ok(beforeDesktop > 0);
      await interior.click();
      await readerPane.getByRole('heading', { name: interiorSubject, exact: true }).waitFor();
      const readerBounds = await readerPane.boundingBox();
      const splitListBounds = await list.boundingBox();
      assert.ok(Math.abs(splitListBounds.width - initial.paneWidths.listWidth) < 1);
      assert.ok(Math.abs(splitListBounds.x + splitListBounds.width - readerBounds.x) < 1);
      assert.ok(Math.abs(readerBounds.x + readerBounds.width - listWidth) < 1);
      assert.equal(await page.evaluate(() => window.fixtureMessageReads.length), 1);
      const splitterBounds = await listSplitter.boundingBox();
      const x = splitterBounds.x + splitterBounds.width / 2;
      const y = splitterBounds.y + splitterBounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 40, y, { steps: 5 });
      await listSplitter.and(page.locator('[aria-valuenow="436"]')).waitFor();
      assert.deepEqual((await page.evaluate(() => window.mailManager.getWorkspace())).paneWidths, initial.paneWidths);
      await page.mouse.up();
      const availableListSplitter = listSplitter.and(page.locator(':not([aria-disabled="true"])'));
      await availableListSplitter.dblclick();
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).paneWidths.listWidth === 396);
      await availableListSplitter.press('ArrowRight');
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).paneWidths.listWidth === 412);
      paneWidths = (await page.evaluate(() => window.mailManager.getWorkspace())).paneWidths;
      assert.equal(paneWidths.sidebarWidth, initial.paneWidths.sidebarWidth);
      const splitScroll = await scroller.evaluate((element) => element.scrollTop);
      await button(readerPane, '关闭阅读区').click();
      await assertListOnly(page, 1);
      assert.equal(await interior.evaluate((element) => element === document.activeElement), true);
      const restoredScroll = await scroller.evaluate((element) => element.scrollTop);
      assert.ok(Math.abs(restoredScroll - splitScroll) < 2, `Desktop scroll changed from ${splitScroll} to ${restoredScroll}`);
      assert.ok(Math.abs((await list.boundingBox()).width - listWidth) < 1);

      await page.setViewportSize({ width: 980, height: 820 });
      await interior.scrollIntoViewIfNeeded();
      const beforeCompact = await scroller.evaluate((element) => element.scrollTop);
      await interior.click();
      await readerPane.getByRole('heading', { name: interiorSubject, exact: true }).waitFor();
      assert.equal(await list.isVisible(), false);
      assert.equal(await listSplitter.count(), 0);
      assert.ok(Math.abs((await readerPane.boundingBox()).width - 980) < 1);
      await button(readerPane, '返回列表').click();
      await assertListOnly(page, 2);
      assert.equal(await interior.evaluate((element) => element === document.activeElement), true);
      assert.ok(Math.abs(await scroller.evaluate((element) => element.scrollTop) - beforeCompact) < 2);
      await page.setViewportSize({ width: 1360, height: 820 });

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
      assert.equal(await space.getByRole('progressbar', { name: `${firstName} 本机索引占比` }).getAttribute('aria-valuetext'), '100%');
      await button(space, '邮箱用量').click();
      await space.getByText('已同步邮件大小（估算）', { exact: true }).waitFor();
      assert.equal(await space.getByRole('progressbar').count(), 0);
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
      const textLink = reader.getByRole('link', { name: '打开邮件网页', exact: true });
      assert.equal(await textLink.getAttribute('href'), styledWebAddress);
      await textLink.press('Enter');
      assert.deepEqual(await openedMailLinks(profile, 1), [styledWebAddress]);
      await reader.getByRole('img', { name: '邮件内嵌图片' }).click();
      assert.deepEqual(await openedMailLinks(profile, 2), [styledWebAddress, styledWebAddress]);
      await page.waitForFunction(() => {
        const frame = document.querySelector('iframe[title="邮件正文"]');
        const reader = document.querySelector('.reading-scroll');
        const documentScroll = frame?.contentDocument?.scrollingElement;
        return documentScroll && reader && frame.clientHeight > reader.clientHeight &&
          documentScroll.scrollHeight <= frame.clientHeight + 1;
      });
      await reader.getByRole('link', { name: '前往正文末尾', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.reading-scroll').scrollTop > 0);
      assert.equal(await htmlText.evaluate((element) => element.ownerDocument.scrollingElement.scrollTop), 0);
      assert.deepEqual(await openedMailLinks(profile, 2), [styledWebAddress, styledWebAddress]);
      assert.equal(await page.locator('.account-row').filter({ hasText: firstName }).locator('.connection-dot').count(), 0);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await htmlText.scrollIntoViewIfNeeded();
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '格式化邮件.png'), scale: 'css' });
      }
      await textLink.press('Escape');
      await assertListOnly(page, 3);
      const firstMail = button(list, first.messages[0].subject);
      assert.equal(await firstMail.evaluate((element) => element === document.activeElement), true);
      await firstMail.click();
      await button(page, '查看纯文本').click();
      await page.locator('.plain-message').filter({ hasText: 'café' }).waitFor();
      await page.getByRole('link', { name: styledWebAddress, exact: true }).click();
      assert.deepEqual(await openedMailLinks(profile, 3), [styledWebAddress, styledWebAddress, styledWebAddress]);
      const rejectedLink = await page.evaluate(() => window.mailManager.openMailLink('about:blank'));
      assert.deepEqual([rejectedLink.ok, rejectedLink.code], [false, 'invalid']);
      assert.deepEqual(await openedMailLinks(profile, 3), [styledWebAddress, styledWebAddress, styledWebAddress]);
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '白昼工作台.png'), scale: 'css' });
      }

      await button(page, '设置').click();
      const settings = accountDialog(page, '设置');
      await settings.getByLabel('默认阅读格式', { exact: true }).selectOption('text');
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).readingMode === 'text');
      await settings.getByRole('checkbox', { name: '关闭窗口时最小化到系统托盘', exact: true }).click();
      await page.waitForFunction(async () => (await window.mailManager.getWorkspace()).closeToTray);
      await button(settings, '关闭窗口').click();
      const nativeHandle = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `(Get-Process -Id ${app.pid}).MainWindowHandle.ToInt64()`], { encoding: 'utf8', windowsHide: true }).trim());
      assert.ok(nativeHandle > 0);
      assert.equal(windowSignal(nativeHandle, 0x0112, 0xF060), true);
      await until(() => !windowSignal(nativeHandle), 'The app did not minimize to the tray.');
      const restart = spawn(executablePath, [], { env: app.env, windowsHide: true, stdio: 'ignore' });
      assert.equal((await once(restart, 'exit'))[0], 0);
      await until(() => windowSignal(nativeHandle), 'Launching the app again did not restore the first window.');
      await button(page, '保存附件 样本.bin').click();
      await page.getByText('已保存 样本.bin', { exact: true }).waitFor();
      assert.deepEqual(await readFile(saved), Buffer.from([0, 128, 255, 7]));

      await button(page, '回复').click();
      const reply = accountDialog(page, '回复邮件');
      assert.equal(await reply.getByLabel('收件人', { exact: true }).inputValue(), 'reply@example.test');
      await reply.getByLabel('正文', { exact: true }).fill('通过本机测试邮箱回复。');
      await button(reply, '添加附件').click();
      await reply.getByText('pick-attachment.txt', { exact: true }).waitFor();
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

      const oauthLinks = [];
      for (const [provider, links] of [
        ['Gmail', [
          ['启用 Gmail API', 'https://console.cloud.google.com/apis/library/gmail.googleapis.com'],
          ['创建 OAuth 客户端', 'https://console.cloud.google.com/auth/clients'],
        ]],
        ['Outlook', [
          ['打开应用注册', 'https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade'],
          ['打开 IMAP 设置', 'https://go.microsoft.com/fwlink/?linkid=875424'],
        ]],
      ]) {
        await button(await openAccounts(page), '添加账号').click();
        await button(accountDialog(page, '添加账号'), provider).click();
        await button(accountDialog(page, '连接邮箱'), '配置 OAuth 客户端').click();
        const oauth = accountDialog(page, '配置 OAuth 客户端');
        const clientId = oauth.getByLabel('客户端 ID', { exact: true });
        await clientId.fill('fixture-client-id');
        for (const [label, url] of links) {
          await button(oauth, label).click();
          oauthLinks.push(url);
          assert.deepEqual((await openedMailLinks(profile, 3 + oauthLinks.length)).slice(3), oauthLinks);
          assert.equal(await clientId.inputValue(), 'fixture-client-id');
        }
        await button(oauth, '关闭窗口').click();
      }
      assert.deepEqual((await page.evaluate(() => window.mailManager.getWorkspace())).oauthConfigured, initial.oauthConfigured);

      await addByUi(page, secondName, second);
      await assertListOnly(page, 4);
      assert.equal(await button(page, first.messages[0].subject).count(), 0);
      const liveAccounts = (await page.evaluate(() => window.mailManager.getWorkspace())).accounts;
      firstId = liveAccounts.find((account) => account.name === firstName).id;
      secondId = liveAccounts.find((account) => account.name === secondName).id;
      assert.notEqual(firstId, secondId);
      await button(page, '设置').click();
      await button(accountDialog(page, '设置'), '查看占用空间').click();
      await space.getByRole('progressbar', { name: `${secondName} 本机索引占比` }).waitFor();
      await button(space, '邮箱用量').click();
      const quotaBar = space.getByRole('progressbar', { name: `${secondName} 邮箱配额用量` });
      assert.equal(await quotaBar.getAttribute('aria-valuetext'), '25%');
      assert.equal(await quotaBar.getAttribute('max'), String(1024 * 1024));
      assert.equal(await quotaBar.getAttribute('value'), String(256 * 1024));
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '邮件占用空间.png'), scale: 'css' });
      }
      await button(space, '关闭窗口').click();

      await button(page, '写邮件').click();
      const compose = accountDialog(page, '写邮件');
      await compose.getByRole('combobox').selectOption(secondId);
      await compose.getByLabel('收件人', { exact: true }).fill('recipient@example.test');
      await compose.getByLabel('主题', { exact: true }).fill('本机发件验收');
      await compose.getByLabel('正文', { exact: true }).fill('通过第二账号发送。');
      await button(compose, '添加附件').click();
      await compose.getByText('pick-attachment.txt', { exact: true }).waitFor();
      await button(compose, '检查发送信息').click();
      assert.equal(second.received.length, 0);
      assert.match(await confirmation.innerText(), /second@example\.test/);
      assert.match(await confirmation.innerText(), /pick-attachment\.txt/);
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

      const rail = await openAccounts(page);
      const grouping = rail.getByLabel('账号分组方式', { exact: true });
      assert.equal(await grouping.inputValue(), 'provider');
      await rail.locator('button[aria-expanded]').filter({ hasText: '其他邮箱' }).waitFor();
      await manage(page, renamed);
      await button(page.getByRole('dialog'), '编辑分组').click();
      await page.getByRole('dialog').getByLabel('分组名称', { exact: true }).fill('工作邮箱');
      await button(page.getByRole('dialog'), '保存分组').click();
      await page.waitForFunction(async (id) => (await window.mailManager.getWorkspace()).accounts
        .find((item) => item.id === id)?.groupName === '工作邮箱', firstId);
      await button(page.getByRole('dialog'), '关闭窗口').click();
      await openAccounts(page);
      await grouping.selectOption('custom');
      const customGroup = rail.locator('button[aria-expanded]').filter({ hasText: '工作邮箱' });
      const firstRow = rail.locator('.account-row').filter({ hasText: renamed });
      const secondRow = rail.locator('.account-row').filter({ hasText: secondName });
      await customGroup.click();
      await firstRow.waitFor({ state: 'hidden' });
      await customGroup.click();
      await firstRow.locator('.account-unread').filter({ hasText: /^207$/u }).waitFor();
      await secondRow.locator('.account-unread').filter({ hasText: /^2$/u }).waitFor();

      await button(page, '切换邮箱').press('Escape');
      await button(list, '全部未读').click();
      await assertListOnly(page, 4);
      await button(list, '选择邮件').click();
      await list.getByText('全选当前筛选结果', { exact: true }).click();
      await list.locator('.batch-selected-count').filter({ hasText: /^已选 209 封$/u }).waitFor();
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '全部未读.png'), scale: 'css' });
      }
      first.state.rejectStore = true;
      await button(list, '批量标为已读').click();
      await list.locator('.batch-result').filter({ hasText: /已将 2 封邮件标为已读.*207 封标记失败/u }).waitFor();
      await list.locator('.batch-failure').filter({ hasText: renamed }).waitFor();
      await openAccounts(page);
      await secondRow.locator('.account-unread').filter({ hasText: /^0$/u }).waitFor();
      await button(page, '切换邮箱').press('Escape');
      const retained = list.getByRole('checkbox', { name: `选择 ${first.messages[0].subject}（${renamed}）`, exact: true });
      assert.equal(await retained.isChecked(), true);
      assert.equal(first.messages.filter(({ flags }) => !flags.includes('\\Seen')).length, 207);
      first.state.rejectStore = false;
      await button(list, '批量标为已读').click();
      await list.locator('.batch-result').filter({ hasText: /已将 207 封邮件标为已读/u }).waitFor();
      await openAccounts(page);
      await firstRow.locator('.account-unread').filter({ hasText: /^0$/u }).waitFor();
      await button(page, '切换邮箱').press('Escape');
      assert.ok(first.messages.every(({ flags }) => flags.includes('\\Seen')));

      const appearanceTrigger = button(page, '外观');
      await appearanceTrigger.click();
      const appearance = accountDialog(page, '外观');
      const performanceMode = appearance.getByRole('switch', { name: '性能模式', exact: true });
      assert.equal(await performanceMode.isChecked(), false);
      await performanceMode.click();
      await page.waitForFunction(() => document.documentElement.dataset.performanceMode === 'true');
      assert.equal(await performanceMode.isChecked(), true);
      await appearanceTrigger.click();

      assert.equal(windowSignal(nativeHandle, 0x0112, 0xF060), true);
      await until(() => !windowSignal(nativeHandle), 'The window was not in the tray before the sync check.');
      const inbox = first.folders.get('INBOX');
      const backgroundSubject = '托盘自动收件验收';
      inbox.messages.push({ ...inbox.messages[0], uid: inbox.nextUid++, date: new Date(), subject: backgroundSubject, flags: '' });
      assert.equal(windowSignal(nativeHandle, 0x0218, 0x0012), true);
      await page.waitForFunction(async ({ id, subject }) => {
        const result = await window.mailManager.getMessages(id, 'INBOX', 0, { subject, read: 'unread' });
        return result.ok && result.value.messages[0]?.subject === subject;
      }, { id: firstId, subject: backgroundSubject });
      const reopen = spawn(executablePath, [], { env: app.env, windowsHide: true, stdio: 'ignore' });
      assert.equal((await once(reopen, 'exit'))[0], 0);
      await button(list, backgroundSubject).waitFor();
      await assertListOnly(page, 4);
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
      persisted.prepare('DELETE FROM inbox_cursors WHERE account_id = ?').run(firstId);
    } finally {
      persisted.close();
    }

    first.state.failedFolders.add('INBOX');
    await withApp(profile, caFile, async (page) => {
      await button(page, '切换邮箱').waitFor();
      await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
      await page.waitForFunction(() => document.documentElement.dataset.performanceMode === 'true');
      const restoredSettings = await page.evaluate(() => window.mailManager.getWorkspace());
      assert.equal(restoredSettings.theme, 'light');
      assert.equal(restoredSettings.performanceMode, true);
      assert.equal(restoredSettings.readingMode, 'text');
      assert.equal(restoredSettings.closeToTray, true);
      assert.equal(restoredSettings.accountGrouping, 'custom');
      assert.deepEqual(restoredSettings.paneWidths, paneWidths);
      assert.equal(restoredSettings.accounts.find(({ id }) => id === firstId).groupName, '工作邮箱');
      await chooseTheme(page, 'dark');
      const loaded = await page.evaluate(() => window.mailManager.getMessages(null));
      assert.equal(loaded.ok, true);
      assert.ok(loaded.value.messages.some(({ accountId }) => accountId === firstId));
      assert.ok(loaded.value.messages.some(({ accountId }) => accountId === secondId));
      const migrated = await page.evaluate(id => window.mailManager.getMessages(id, 'INBOX', 0, {
        subject: '0.2.0 缓存迁移验收', read: 'all',
      }), firstId);
      assert.equal(migrated.ok, true);
      assert.equal(migrated.value.total, 1);
      assert.equal(migrated.value.messages[0].folderId, 'INBOX');
      first.state.failedFolders.delete('INBOX');
      if (process.env.MAILMANAGER_CAPTURE_DIR) {
        await page.screenshot({ path: join(process.env.MAILMANAGER_CAPTURE_DIR, '黑夜工作台.png'), scale: 'css' });
      }

      const archiveSubject = first.messages[0].subject;
      await button(page, archiveSubject).waitFor();
      await assertListOnly(page, 0);
      assert.match(await button(page, '切换邮箱').innerText(), /所有账号/u);
      await button(page, archiveSubject).click();
      await page.getByRole('heading', { name: archiveSubject, exact: true }).waitFor();
      await page.locator('.plain-message').filter({ hasText: 'café' }).waitFor();
      await button(page, '查看格式化正文').waitFor();
      await button(page, '归档').click();
      await button(page, archiveSubject).waitFor({ state: 'hidden' });
      assert.ok(first.folders.get('Archive').messages.some(({ subject }) => subject === archiveSubject));
      assert.ok(!second.folders.get('Archive').messages.some(({ subject }) => subject === archiveSubject));
      await assertListOnly(page, 1);

      const folderPicker = page.getByRole('combobox', { name: '切换文件夹', exact: true });
      await button(await openAccounts(page), new RegExp('^' + renamed)).click();
      await folderPicker.selectOption('Archive');
      await button(page, archiveSubject).waitFor();
      await assertListOnly(page, 1);
      await button(await openAccounts(page), new RegExp('^' + secondName)).click();
      await folderPicker.selectOption('Projects');
      await button(page, 'Recent project update').waitFor();
      await button(page, historySubject).waitFor();
      await assertListOnly(page, 1);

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

      await button(await openAccounts(page), '所有账号').click();
      first.state.failedFolders.add('Projects');
      await page.getByRole('searchbox', { name: '搜索邮件' }).fill(historySubject);
      await button(page, '搜索邮箱').click();
      await page.getByRole('heading', { name: '邮箱搜索结果', exact: true }).waitFor();
      await page.getByText(/未完整检查.*收件测试改名/).first().waitFor();
      assert.equal(await button(page, historySubject).count(), 1);
      await assertListOnly(page, 1);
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
      assert.ok(projectCache.ok && projectCache.value.messages.some(({ subject }) => subject === historySubject));
      await button(page, '同步全部邮件').click();
      await page.getByText(/同步未覆盖全部目标文件夹.*收件测试改名/).waitFor();
      assert.deepEqual(await page.evaluate((id) => window.mailManager.getMessages(id, 'Projects'), firstId), projectCache);
      await assertListOnly(page, 2);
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
    console.log('Packaged WebView2 UI passed: full-width inbox, on-demand reading, appearance persistence, OAuth and MIME links, account grouping, batch read, paging, tray inbox sync, migration, search, SMTP and DPAPI.');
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
