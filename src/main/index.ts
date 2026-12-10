import { join } from 'node:path';
import { DesktopConnection } from './desktop-connection';
import { InboxSync } from './inbox-sync';
import { desktopRequests } from './ipc';
import { MailClient } from './mail-client';
import { windowsCredentials } from './platform';
import { AppUpdates } from './updates';
import { Workspace } from './workspace';

const [profile, version] = process.argv.slice(2);
if (!profile || !version) throw new Error('MailManager requires a workspace path and version.');

const desktop = new DesktopConnection();
const workspace = new Workspace(profile, version, windowsCredentials(profile, desktop));
const client = new MailClient(workspace, desktop);
const cache = process.env.MAILMANAGER_TEST_PROFILE
  ? join(profile, 'updater')
  : join(process.env.LOCALAPPDATA ?? profile, 'mailmanager-updater');
const updates = new AppUpdates(version, cache, desktop, state => desktop.notify('workspace:update-state', state));
const inbox = new InboxSync(workspace, client, accountId => desktop.notify('mail:inbox-sync', accountId));

desktop.listen(desktopRequests(workspace, client, desktop, updates), () => inbox.check(), async () => {
  await inbox.stop();
  workspace.close();
});
inbox.start();
void Promise.all([desktop.setTheme(workspace.getTheme()), desktop.setCloseToTray(workspace.getCloseToTray())])
  .catch(() => process.stdin.destroy());
void updates.cleanupInstalled();
