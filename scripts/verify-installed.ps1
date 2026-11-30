param(
  [Parameter(Mandatory = $true)]
  [string]$Installer
)

$ErrorActionPreference = 'Stop'
$installerPath = (Resolve-Path -LiteralPath $Installer).Path
if ((Get-Item -LiteralPath $installerPath).Extension -ne '.exe') { throw 'Select the MailManager Windows installer.' }

$existingMailManager = Get-ItemProperty -Path @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
) -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -match '^MailManager(?:\s|$)' }
if ($existingMailManager -or (Get-Process -Name MailManager -ErrorAction SilentlyContinue)) {
  throw 'Run the test from a Windows profile with no installed or running MailManager.'
}

$installRoot = (New-Item -ItemType Directory -Path (
  Join-Path ([System.IO.Path]::GetTempPath()) ('mailmanager-install-test-' + [guid]::NewGuid().ToString('N'))
)).FullName
$appDir = Join-Path $installRoot 'MailManager'
$appExe = Join-Path $appDir 'MailManager.exe'
$uninstaller = Join-Path $appDir 'Uninstall MailManager.exe'

try {
  $installResult = Start-Process -FilePath $installerPath -ArgumentList @('/S', ('/D=' + $appDir)) -WindowStyle Hidden -Wait -PassThru
  if ($installResult.ExitCode -ne 0 -or !(Test-Path -LiteralPath $appExe -PathType Leaf)) {
    throw 'Installer did not create the app in the isolated directory.'
  }
  Write-Output 'Installer deployed MailManager to a fresh directory.'
  npm run verify:packaged -- $appExe
  if ($LASTEXITCODE -ne 0) { throw 'Installed app verification failed.' }
} finally {
  if (Test-Path -LiteralPath $uninstaller -PathType Leaf) {
    $resolvedUninstaller = (Resolve-Path -LiteralPath $uninstaller).Path
    if ((Split-Path -LiteralPath $resolvedUninstaller) -ne $appDir) { throw 'Unexpected uninstaller location.' }
    $uninstallResult = Start-Process -FilePath $resolvedUninstaller -ArgumentList '/S' -WindowStyle Hidden -Wait -PassThru
    if ($uninstallResult.ExitCode -ne 0 -or (Test-Path -LiteralPath $appExe)) {
      throw 'The isolated test instance was not fully uninstalled.'
    }
    Write-Output 'Installer uninstall removed the isolated app.'
  }
}
