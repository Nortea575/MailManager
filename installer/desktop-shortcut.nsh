!include nsDialogs.nsh

!ifndef BUILD_UNINSTALLER
  Var MailManagerDesktopShortcut
!endif

!macro customPageAfterChangeDir
  Page custom MailManagerShortcutPage
!macroend

!macro customHeader
  !ifdef BUILD_UNINSTALLER
    ; Let the template remove our shortcut and keep it during upgrades.
    !undef DO_NOT_CREATE_DESKTOP_SHORTCUT
  !else
    Function MailManagerShortcutPage
      ${If} ${isUpdated}
        Abort
      ${EndIf}

      nsDialogs::Create 1018
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}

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
      nsDialogs::Show
    FunctionEnd

    Function MailManagerShortcutChanged
      Pop $0
      ${NSD_GetState} $0 $MailManagerDesktopShortcut
    FunctionEnd
  !endif
!macroend

!macro customInit
  StrCpy $MailManagerDesktopShortcut ${BST_UNCHECKED}
!macroend

!macro customInstall
  ${If} $MailManagerDesktopShortcut == ${BST_CHECKED}
  ${AndIfNot} ${isNoDesktopShortcut}
    CreateShortCut "$newDesktopLink" "$appExe" "" "$appExe" 0 "" "" "${APP_DESCRIPTION}"
    ClearErrors
    WinShell::SetLnkAUMI "$newDesktopLink" "${APP_ID}"
    System::Call 'shell32::SHChangeNotify(i, i, i, i) v (0x08000000, 0, 0, 0)'
  ${EndIf}
!macroend
