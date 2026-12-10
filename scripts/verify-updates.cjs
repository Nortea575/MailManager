const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { AppUpdates } = require('../dist/desktop/main/updates.js');

test('checks a release, verifies its digest and maintains one cached installer', async () => {
  const base = await realpath(tmpdir());
  const cache = await mkdtemp(join(base, 'mailmanager-updater-'));
  const pending = join(cache, 'pending');
  const filename = 'MailManager-5.1.0-Windows-x64-Setup.exe';
  const bytes = Buffer.from('Synthetic installer payload');
  const digest = createHash('sha256').update(bytes).digest('hex');
  let body = Buffer.from('Wrong installer content!');
  let launched;
  const states = [];
  const download = async (url) => url.startsWith('https://api.github.com/')
    ? Response.json({ tag_name: 'v5.1.0', draft: false, prerelease: false,
      assets: [{ name: filename, size: bytes.length, state: 'uploaded', digest: 'sha256:' + digest }] })
    : new Response(body);
  try {
    await mkdir(pending);
    await writeFile(join(cache, 'installer.exe'), bytes);
    await writeFile(join(pending, 'MailManager-5.0.0-Windows-x64-Setup.exe'), bytes);
    const updates = new AppUpdates('5.0.0', cache,
      { installUpdate: async path => { launched = path; } }, state => states.push(state.status), download);

    await updates.cleanupInstalled();
    assert.deepEqual(await readdir(cache), ['pending']);
    assert.deepEqual(await readdir(pending), []);
    await updates.check();
    assert.equal(updates.getState().status, 'available');
    await assert.rejects(updates.download(), /校验失败/u);
    assert.deepEqual(await readdir(pending), []);
    body = bytes;
    await updates.download();
    assert.deepEqual(await readdir(pending), [filename]);
    assert.deepEqual(await readFile(join(pending, filename)), bytes);

    const resumed = new AppUpdates('5.0.0', cache,
      { installUpdate: async path => { launched = path; } }, () => {}, download);
    await resumed.cleanupInstalled();
    await resumed.check();
    assert.equal(resumed.getState().status, 'downloaded');
    await resumed.install();
    assert.equal(launched, join(pending, filename));
    assert.ok(states.includes('downloading'));
  } finally {
    assert.equal(dirname(cache), base);
    await rm(cache, { recursive: true, force: true });
  }
});
