!include nsDialogs.nsh

!ifndef BUILD_UNINSTALLER
  !include "${PROJECT_DIR}\installer\klay-wizard.nsh"
  Var MailManagerDesktopShortcut
  Var MailManagerProtectedUpdateDir
  Var MailManagerProtectedUpdateAccount
!endif

!macro customPageAfterChangeDir
  Page custom MailManagerShortcutPage MailManagerCheckInstallDirectory
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    ; Let the template remove our shortcut and keep it during upgrades.
    !undef DO_NOT_CREATE_DESKTOP_SHORTCUT
  !else
    !insertmacro MailManagerWizardFunctions

    Function MailManagerCheckWebView2
      SetRegView 32
      ReadRegStr $0 HKLM "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
      ${If} $0 == ""
      ${OrIf} $0 == "0.0.0.0"
        ReadRegStr $0 HKCU "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}" "pv"
      ${EndIf}
      SetRegView lastused
      ${If} $0 == ""
      ${OrIf} $0 == "0.0.0.0"
        InitPluginsDir
        SetOutPath "$PLUGINSDIR"
        File /oname=MicrosoftEdgeWebview2Setup.exe "${PROJECT_DIR}\out\installer-tools\MicrosoftEdgeWebview2Setup.exe"
        ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' $0
        ${If} $0 != 0
          MessageBox MB_OK|MB_ICONEXCLAMATION "WebView2 安装失败。请连接网络后重试。$\r$\nWebView2 setup failed. Connect to the internet and try again." /SD IDOK
          SetErrorLevel 3
          Quit
        ${EndIf}
      ${EndIf}
    FunctionEnd

    Function MailManagerShortcutPage
      ${If} ${isUpdated}
        Abort
      ${EndIf}

      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}

      Push $0
      ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
        !insertmacro MUI_HEADER_TEXT "附加任务" "选择是否在桌面添加 MailManager 快捷方式。"
        StrCpy $0 "创建桌面快捷方式"
      ${Else}
        !insertmacro MUI_HEADER_TEXT "Additional tasks" "Choose whether to add a MailManager shortcut to your desktop."
        StrCpy $0 "Create a desktop shortcut"
      ${EndIf}

      ${NSD_CreateCheckbox} 0 10u 100% 14u "$0"
      Pop $0
      ${NSD_SetState} $0 $MailManagerDesktopShortcut
      ${NSD_OnClick} $0 MailManagerShortcutChanged
      Call MailManagerStylePage
      nsDialogs::Show
    FunctionEnd

    Function MailManagerShortcutChanged
      Pop $0
      ${NSD_GetState} $0 $MailManagerDesktopShortcut
    FunctionEnd

    Function MailManagerCheckInstallDirectory
      ${If} $installMode != "CurrentUser"
        Return
      ${EndIf}

      Call instFilesPre
      Call MailManagerCanWriteInstallDirectory
      ${IfNot} ${Errors}
        Return
      ${EndIf}

      ${If} $INSTDIR == $perUserInstallationFolder
        Call MailManagerShowProtectedUpgradeMessage
        Abort
      ${EndIf}

      ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
        StrCpy $0 "当前用户无法写入此目录：$\r$\n$INSTDIR$\r$\n$\r$\n请返回选择可写目录，或回到安装范围页面，选择“为所有用户安装”并批准 Windows 管理员权限请求。"
      ${Else}
        StrCpy $0 "The current user cannot write to this folder:$\r$\n$INSTDIR$\r$\n$\r$\nGo back and choose a writable folder, or select For all users on the installation options page and approve the Windows administrator prompt."
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$0"
      Abort
    FunctionEnd

    Function MailManagerCanWriteInstallDirectory
      StrCpy $0 $INSTDIR
      StrCpy $1 6 ; FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY
      ${Do}
        System::Call 'kernel32::GetFileAttributesW(w r0) i.r2 ?e'
        Pop $3
        ${If} $2 != -1
          IntOp $2 $2 & 0x10 ; FILE_ATTRIBUTE_DIRECTORY
          ${If} $2 == 0
            ${Break}
          ${EndIf}

          ; Request a directory handle with write access without creating a test file.
          System::Call 'kernel32::CreateFileW(w r0, i r1, i 7, p 0, i 3, i 0x02000000, p 0) p.r2'
          ${If} $2 P<> -1
            System::Call 'kernel32::CloseHandle(p r2)'
            ClearErrors
            Return
          ${EndIf}
          ${Break}
        ${EndIf}
        ${If} $3 != 2 ; ERROR_FILE_NOT_FOUND
        ${AndIf} $3 != 3 ; ERROR_PATH_NOT_FOUND
          ${Break}
        ${EndIf}

        ${GetParent} $0 $0
        StrCpy $2 $0 1 -1
        ${If} $2 == ":"
          StrCpy $0 "$0\"
        ${EndIf}
        StrCpy $1 4 ; FILE_ADD_SUBDIRECTORY
      ${LoopUntil} $0 == ""
      SetErrors
    FunctionEnd

    Function MailManagerShowProtectedUpgradeMessage
      ${If} $LANGUAGE == ${LANG_SIMPCHINESE}
        StrCpy $0 "更新需要写入现有的安装目录：$\r$\n$INSTDIR$\r$\n$\r$\n请使用原 Windows 管理员账号右键单击新版安装包，选择“以管理员身份运行”，然后选择“仅为我安装”以保留原安装范围。"
      ${Else}
        StrCpy $0 "The update needs write access to the existing installation folder:$\r$\n$INSTDIR$\r$\n$\r$\nFrom the original Windows administrator account, right-click the new installer, choose Run as administrator, and select Only for me to keep the existing installation scope."
      ${EndIf}
      MessageBox MB_OK|MB_ICONEXCLAMATION "$0"
    FunctionEnd

    Function MailManagerCheckProtectedUpdate
      GetFullPathName $0 "$INSTDIR"
      ${If} $0 != $INSTDIR
      ${OrIf} $INSTDIR != $perUserInstallationFolder
      ${OrIfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      ${OrIfNot} ${FileExists} "$INSTDIR\${UNINSTALL_FILENAME}"
        SetErrors
        Return
      ${EndIf}

      ; An HKCU installation path alone cannot authorize elevated writes.
      ; Require an administrator-owned directory and reject reparse points along the path.
      System::Call 'advapi32::GetNamedSecurityInfoW(w r0, i 1, i 1, *p .r1, p 0, p 0, p 0, *p .r2) i.r3'
      ${If} $3 != 0
        SetErrors
        Return
      ${EndIf}
      System::Call 'advapi32::IsWellKnownSid(p r1, i 26) i.r3' ; WinBuiltinAdministratorsSid
      System::Call 'advapi32::IsWellKnownSid(p r1, i 22) i.r4' ; WinLocalSystemSid
      System::Call 'kernel32::LocalFree(p r2)'
      ${If} $3 == 0
      ${AndIf} $4 == 0
        SetErrors
        Return
      ${EndIf}

      ${Do}
        System::Call 'kernel32::GetFileAttributesW(w r0) i.r1'
        IntOp $1 $1 & 0x400 ; FILE_ATTRIBUTE_REPARSE_POINT
        ${If} $1 != 0
          SetErrors
          Return
        ${EndIf}
        ${GetParent} $0 $0
        StrCpy $1 $0 1 -1
        ${If} $1 == ":"
          StrCpy $0 "$0\"
        ${EndIf}
      ${LoopUntil} $0 == ""
      ClearErrors
    FunctionEnd

    Function MailManagerResumeProtectedUpdate
      !insertmacro UAC_AsUser_GetGlobalVar $MailManagerProtectedUpdateDir
      ${If} $MailManagerProtectedUpdateDir == ""
      ${AndIf} $hasPerMachineInstallation == "1"
        Return ; The normal machine-wide update manages its own UAC flow.
      ${EndIf}

      ${If} $MailManagerProtectedUpdateDir != ""
        !insertmacro UAC_AsUser_GetGlobalVar $MailManagerProtectedUpdateAccount
        System::Call 'secur32::GetUserNameExW(i 2, w .r0, *i ${NSIS_MAX_STRLEN}) i.r1' ; NameSamCompatible
        IntOp $1 $1 & 0xff ; BOOLEAN is the low byte.
        ${If} $1 != 0
        ${AndIf} $0 == $MailManagerProtectedUpdateAccount
        ${AndIf} $perUserInstallationFolder == $MailManagerProtectedUpdateDir
          StrCpy $hasPerMachineInstallation "0"
          !insertmacro setInstallModePerUser
          StrCpy $INSTDIR $MailManagerProtectedUpdateDir
          Call MailManagerCheckProtectedUpdate
          ${IfNot} ${Errors}
            Return
          ${EndIf}
        ${EndIf}
        StrCpy $INSTDIR $MailManagerProtectedUpdateDir
      ${EndIf}

      Call MailManagerShowProtectedUpgradeMessage
      SetErrorLevel 2
      Quit
    FunctionEnd

    Function MailManagerElevateProtectedUpdate
      Call MailManagerCheckProtectedUpdate
      ${IfNot} ${Errors}
        System::Call 'secur32::GetUserNameExW(i 2, w .r0, *i ${NSIS_MAX_STRLEN}) i.r1' ; NameSamCompatible
        IntOp $1 $1 & 0xff ; BOOLEAN is the low byte.
        ${If} $1 != 0
          StrCpy $MailManagerProtectedUpdateAccount $0
          StrCpy $MailManagerProtectedUpdateDir $INSTDIR
          !insertmacro UAC_RunElevated
          ${If} $0 == 0
          ${AndIf} $1 == 1
            SetErrorLevel $2
            Quit
          ${EndIf}
          ${If} $0 == 1223 ; The user declined the Windows prompt.
            SetErrorLevel 1223
            Quit
          ${EndIf}
        ${EndIf}
      ${EndIf}

      Call MailManagerShowProtectedUpgradeMessage
      SetErrorLevel 2
      Quit
    FunctionEnd
  !endif
!macroend

!macro customInit
  StrCpy $MailManagerDesktopShortcut ${BST_UNCHECKED}
  ${If} ${Silent}
    ${If} ${isUpdated}
    ${AndIf} ${UAC_IsInnerInstance}
      Call MailManagerResumeProtectedUpdate
    ${ElseIf} $hasPerMachineInstallation != "1"
      Call MailManagerCanWriteInstallDirectory
      ${If} ${Errors}
        ${If} ${isUpdated}
          Call MailManagerElevateProtectedUpdate
        ${EndIf}
        SetErrorLevel 2
        Quit
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Call MailManagerCheckWebView2
!macroend

!macro customInstall
  ; The protected-directory upgrade replaces files without invoking the old uninstaller.
  ${If} ${FileExists} "$INSTDIR\resources\app.asar"
    Delete "$INSTDIR\chrome_100_percent.pak"
    Delete "$INSTDIR\chrome_200_percent.pak"
    Delete "$INSTDIR\d3dcompiler_47.dll"
    Delete "$INSTDIR\dxcompiler.dll"
    Delete "$INSTDIR\dxil.dll"
    Delete "$INSTDIR\ffmpeg.dll"
    Delete "$INSTDIR\icudtl.dat"
    Delete "$INSTDIR\libEGL.dll"
    Delete "$INSTDIR\libGLESv2.dll"
    Delete "$INSTDIR\LICENSE"
    Delete "$INSTDIR\LICENSES.chromium.html"
    Delete "$INSTDIR\resources.pak"
    Delete "$INSTDIR\snapshot_blob.bin"
    Delete "$INSTDIR\v8_context_snapshot.bin"
    Delete "$INSTDIR\vk_swiftshader.dll"
    Delete "$INSTDIR\vk_swiftshader_icd.json"
    Delete "$INSTDIR\vulkan-1.dll"
    Delete "$INSTDIR\locales\*.pak"
    RMDir "$INSTDIR\locales"
    Delete "$INSTDIR\resources\app-update.yml"
    Delete "$INSTDIR\resources\dot-server.json"
    Delete "$INSTDIR\resources\dot-server.tar.gz"
    Delete "$INSTDIR\resources\elevate.exe"
    Delete "$INSTDIR\resources\app.asar"
  ${EndIf}
  ${If} $MailManagerDesktopShortcut == ${BST_CHECKED}
  ${AndIfNot} ${isNoDesktopShortcut}
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
  ${EndIf}
!macroend
