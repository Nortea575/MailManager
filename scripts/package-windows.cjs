const { cpSync, readFileSync, writeFileSync } = require('node:fs');
const { resolve, join } = require('node:path');
const { Arch, Platform, build } = require('electron-builder');
const nsis = require('app-builder-lib/out/targets/nsis/nsisUtil');
const config = require('../electron-builder.config.cjs');

const output = resolve(__dirname, '../out');
const templates = join(output, 'nsis-templates');
const installSection = 'installSection.nsh';
const uninstall = /^!insertmacro uninstallOldVersion SHELL_CONTEXT\r?\n!insertmacro handleUninstallResult SHELL_CONTEXT$/mu;
const source = readFileSync(join(nsis.nsisTemplatesDir, installSection), 'utf8');
if (!uninstall.test(source)) throw new Error('The NSIS upgrade template no longer has the expected uninstall step.');

// A protected per-user upgrade must not execute an old command read from HKCU with administrator privileges.
cpSync(nsis.nsisTemplatesDir, templates, { recursive: true });
writeFileSync(join(templates, installSection), source.replace(uninstall, (step) =>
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
nsis.nsisTemplatesDir = templates;

build({
  targets: Platform.WINDOWS.createTarget(['nsis'], Arch.x64),
  prepackaged: join(output, 'MailManager-win32-x64'),
  config,
  publish: 'never',
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
