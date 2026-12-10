const { execFileSync } = require('node:child_process');
const { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } = require('node:fs');
const { homedir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { Arch, Platform, build } = require('electron-builder');
const nsis = require('app-builder-lib/out/targets/nsis/nsisUtil');
const config = require('../electron-builder.config.cjs');
const { version } = require('../package.json');

const project = resolve(__dirname, '..');
const output = join(project, 'out');
const fixtures = process.argv.includes('--fixtures');
const onlyStage = process.argv.includes('--stage') || fixtures;
const nuget = process.env.NUGET_PACKAGES ?? join(homedir(), '.nuget', 'packages');
const sdkVersion = '1.0.4314.35';

async function download(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}).`);
  return Buffer.from(await response.arrayBuffer());
}

async function stage() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 Node.js is required.');
  mkdirSync(output, { recursive: true });
  const scratch = mkdtempSync(join(output, fixtures ? 'verify-' : 'build-'));
  const app = join(scratch, 'MailManager-win32-x64');
  const native = join(scratch, 'native');
  const resources = join(app, 'resources');
  const backend = join(resources, 'backend');
  const licenses = join(resources, 'licenses');

  execFileSync('dotnet', [
    'build', 'src/windows/MailManager.csproj', '-c', 'Release', '-o', native,
    `-p:Version=${version}`, `-p:MailManagerFixtures=${fixtures}`, '-p:NuGetAudit=false',
  ], { cwd: project, stdio: 'inherit' });
  mkdirSync(licenses, { recursive: true });
  for (const filename of [
    'MailManager.exe', 'MailManager.exe.config', 'Microsoft.Web.WebView2.Core.dll',
    'Microsoft.Web.WebView2.WinForms.dll', 'WebView2Loader.dll',
  ]) copyFileSync(join(native, filename), join(app, filename));
  cpSync(join(project, 'dist/renderer'), join(resources, 'renderer'), { recursive: true });
  cpSync(join(project, 'dist/desktop'), backend, { recursive: true });
  copyFileSync(process.execPath, join(resources, 'node.exe'));
  copyFileSync(join(project, 'package.json'), join(backend, 'package.json'));
  copyFileSync(join(project, 'package-lock.json'), join(backend, 'package-lock.json'));

  const npm = process.env.npm_execpath ?? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  execFileSync(process.execPath, [npm, 'ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: backend, stdio: 'inherit',
  });

  const sdk = join(nuget, 'microsoft.web.webview2', sdkVersion);
  copyFileSync(join(sdk, 'LICENSE.txt'), join(licenses, 'WebView2-LICENSE.txt'));
  copyFileSync(join(sdk, 'NOTICE.txt'), join(licenses, 'WebView2-NOTICE.txt'));
  const nodeLicense = await download(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  writeFileSync(join(licenses, 'Node-LICENSE.txt'), nodeLicense);
  return { app, scratch };
}

async function packageInstaller(app, scratch) {
  const tools = join(output, 'installer-tools');
  mkdirSync(tools, { recursive: true });
  const bootstrapper = join(tools, 'MicrosoftEdgeWebview2Setup.exe');
  if (!existsSync(bootstrapper)) {
    const bytes = await download('https://go.microsoft.com/fwlink/p/?LinkId=2124703');
    if (bytes.subarray(0, 2).toString('ascii') !== 'MZ') throw new Error('The WebView2 bootstrapper is not an executable.');
    writeFileSync(bootstrapper, bytes);
  }
  const templates = join(scratch, 'nsis-templates');
  cpSync(nsis.nsisTemplatesDir, templates, { recursive: true });
  const installSection = join(templates, 'installSection.nsh');
  const uninstall = /^!insertmacro uninstallOldVersion SHELL_CONTEXT\r?\n!insertmacro handleUninstallResult SHELL_CONTEXT$/mu;
  const source = readFileSync(installSection, 'utf8');
  if (!uninstall.test(source)) throw new Error('The installer upgrade template has changed.');
  // An elevated per-user upgrade must never run the command registered in HKCU.
  writeFileSync(installSection, source.replace(uninstall, step =>
    '${If} $MailManagerProtectedUpdateDir == ""\n' + step + '\n${EndIf}'));
  const wizard = join(templates, 'assistedInstaller.nsh');
  const wizardStyles = {
    PAGE_INSTALL_MODE: 'MailManagerStyleInstallMode',
    MUI_PAGE_DIRECTORY: 'MailManagerStyleCurrentPage',
    MUI_PAGE_INSTFILES: 'MailManagerStyleCurrentPage',
    MUI_PAGE_FINISH: 'MailManagerStyleFinishPage',
  };
  const wizardPages = /^( +)!insertmacro (PAGE_INSTALL_MODE|MUI_PAGE_DIRECTORY|MUI_PAGE_INSTFILES|MUI_PAGE_FINISH)\r?$/gmu;
  writeFileSync(wizard, readFileSync(wizard, 'utf8').replace(wizardPages, (step, indent, page) =>
    `${indent}!ifndef BUILD_UNINSTALLER\n${indent}  !define MUI_PAGE_CUSTOMFUNCTION_SHOW ${wizardStyles[page]}\n${indent}!endif\n${step}`));
  const cachedInstaller = join(templates, 'include', 'installer.nsh');
  const cachedCopy = /^\s*!insertmacro copyFile "\$EXEPATH" "\$LOCALAPPDATA\\\$\{APP_INSTALLER_STORE_FILE\}"\r?\n/mu;
  const installerTemplate = readFileSync(cachedInstaller, 'utf8');
  if (!cachedCopy.test(installerTemplate)) throw new Error('The installer cache template has changed.');
  writeFileSync(cachedInstaller, installerTemplate.replace(cachedCopy, ''));
  nsis.nsisTemplatesDir = templates;
  return build({
    targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
    prepackaged: app, config, publish: 'never',
  });
}

async function main() {
  const { app, scratch } = await stage();
  console.log(`Staged MailManager ${version} at ${app}`);
  if (onlyStage) return;
  await packageInstaller(app, scratch);
  console.log(`Installer: ${basename(config.directories.output)} / MailManager-${version}-Windows-x64-Setup.exe`);
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
