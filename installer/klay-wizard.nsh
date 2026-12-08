!define MUI_BGCOLOR "FDFDFB"
!define MUI_TEXTCOLOR "171B14"
!define MUI_DIRECTORYPAGE_BGCOLOR "FFFFFF"
!define MUI_DIRECTORYPAGE_TEXTCOLOR "171B14"
!define MUI_CUSTOMFUNCTION_GUIINIT MailManagerStyleWizard

Var MailManagerWizardBodyFont

!macro MailManagerAccentStrip X Y W H
  System::Call 'user32::CreateWindowExW(i 0, w "Static", w "", i 0x50000000, i ${X}, i ${Y}, i ${W}, i ${H}, p $HWNDPARENT, p 0, p 0, p 0) p.r0'
  SetCtlColors $0 "" "D9FB06"
!macroend

!macro MailManagerWizardFunctions
  Function MailManagerStyleWizard
    SetCtlColors $HWNDPARENT "171B14" "F3F5EC"
    CreateFont $MailManagerWizardBodyFont "Segoe UI" "9" "400"
    CreateFont $1 "Segoe UI" "10" "700"
    GetDlgItem $0 $HWNDPARENT 1037
    SendMessage $0 ${WM_SETFONT} $1 1
    GetDlgItem $0 $HWNDPARENT 1038
    SendMessage $0 ${WM_SETFONT} $MailManagerWizardBodyFont 1
    SetCtlColors $0 "545D50" "FDFDFB"

    GetDlgItem $0 $HWNDPARENT 1
    SendMessage $0 ${WM_SETFONT} $1 1
    System::Alloc 16
    Pop $1
    System::Call 'user32::GetWindowRect(p r0, p r1) i'
    System::Call 'user32::MapWindowPoints(p 0, p $HWNDPARENT, p r1, i 2) i'
    System::Call '*$1(i.r2, i.r3, i.r4, i.r5)'
    System::Free $1
    IntOp $4 $4 - $2
    IntOp $5 $5 - $3
    IntOp $1 $5 / 8
    IntOp $6 $1 * 2
    IntOp $6 $6 + $4
    IntOp $7 $2 + $4
    IntOp $8 $3 + $5
    IntOp $2 $2 - $1
    IntOp $9 $3 - $1

    ; The frame sits outside the native button so its focus and UAC shield are drawn by Windows.
    !insertmacro MailManagerAccentStrip r2 r9 r6 r1
    !insertmacro MailManagerAccentStrip r2 r8 r6 r1
    !insertmacro MailManagerAccentStrip r2 r3 r1 r5
    !insertmacro MailManagerAccentStrip r7 r3 r1 r5
  FunctionEnd

  Function MailManagerStyleInstallMode
    Push $MultiUser.InstallModePage
    Call MailManagerStylePage
  FunctionEnd

  Function MailManagerStyleCurrentPage
    FindWindow $0 "#32770" "" $HWNDPARENT
    Push $0
    Call MailManagerStylePage
  FunctionEnd

  Function MailManagerStyleFinishPage
    CreateFont $0 "Segoe UI" "12" "700"
    SendMessage $mui.FinishPage.Title ${WM_SETFONT} $0 1
    SendMessage $mui.FinishPage.Text ${WM_SETFONT} $MailManagerWizardBodyFont 1
  FunctionEnd

  Function MailManagerStylePage
    Pop $0
    SetCtlColors $0 "171B14" "FDFDFB"
    System::Call 'user32::GetWindow(p r0, i 5) p.r1'
    ${While} $1 P<> 0
      System::Call 'user32::GetClassNameW(p r1, w .r2, i 40) i'
      ${If} $2 == "Static"
        SetCtlColors $1 "171B14" "FDFDFB"
        SendMessage $1 ${WM_SETFONT} $MailManagerWizardBodyFont 1
      ${ElseIf} $2 == "Edit"
        SendMessage $1 ${WM_SETFONT} $MailManagerWizardBodyFont 1
      ${ElseIf} $2 == "Button"
        System::Call 'user32::GetWindowLongW(p r1, i -16) i.r3'
        IntOp $3 $3 & 0xf
        ${If} $3 != 0
        ${AndIf} $3 != 1
          SetCtlColors $1 "171B14" "FDFDFB"
          SendMessage $1 ${WM_SETFONT} $MailManagerWizardBodyFont 1
        ${EndIf}
      ${EndIf}
      System::Call 'user32::GetWindow(p r1, i 2) p.r1'
    ${EndWhile}
  FunctionEnd
!macroend
