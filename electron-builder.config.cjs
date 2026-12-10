module.exports = {
  "framework": "libui",
  "appId": "cn.mailmanager.desktop",
  "productName": "MailManager",
  "artifactName": "MailManager-${version}-Windows-${arch}-Setup.${ext}",
  "directories": {
    "output": "out/installer"
  },
  "publish": {
    "provider": "github",
    "owner": "Nortea575",
    "repo": "MailManager",
    "channel": "latest"
  },
  "win": {
    "target": "nsis",
    "signAndEditExecutable": false
  },
  "nsis": {
    "include": "installer/desktop-shortcut.nsh",
    "installerIcon": "public/tray.ico",
    "installerHeader": "installer/klay-header.bmp",
    "installerSidebar": "installer/klay-sidebar.bmp",
    "oneClick": false,
    "perMachine": false,
    "allowElevation": true,
    "allowToChangeInstallationDirectory": true,
    "runAfterFinish": false,
    "createDesktopShortcut": false,
    "deleteAppDataOnUninstall": false
  }
};
