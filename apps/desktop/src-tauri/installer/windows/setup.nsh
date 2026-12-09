/*
 * Pamu's native directory and completion customizations extend Tauri's
 * NSIS wizard without replacing its install, update, or removal sections.
 */

!include "nsDialogs.nsh"

!tempfile PamuPalette
!system 'node "${__FILEDIR__}\write-theme.mjs" "${PamuPalette}"' = 0
!include "${PamuPalette}"
!delfile "${PamuPalette}"
!undef PamuPalette

!define MUI_BGCOLOR "${PAMU_SURFACE_COLOR}"
!define MUI_TEXTCOLOR "${PAMU_TEXT_COLOR}"
SetFont "Segoe UI" 9
SetFont /LANG=2052 "Microsoft YaHei UI" 9
ShowInstDetails show

Var PamuFinishIconImage

!macro PamuInstallerLanguages
  LangString PamuDirectoryNote ${LANG_ENGLISH} "Choose where to install Pamu for the current Windows user. Threads and settings are stored in your user data folder."
  LangString PamuInvalidDirectory ${LANG_ENGLISH} "Choose a writable folder for Pamu, such as D:\Apps\Pamu."
  LangString PamuCheckRuntime ${LANG_ENGLISH} "Checking the WebView2 Runtime"
  LangString PamuCopyFiles ${LANG_ENGLISH} "Copying Pamu and its bundled resources"
  LangString PamuRegisterApplication ${LANG_ENGLISH} "Registering Pamu in Windows"
  LangString PamuPrepareShortcuts ${LANG_ENGLISH} "Setting up shortcuts"
  LangString PamuFinishTitle ${LANG_ENGLISH} "Pamu is installed"
  LangString PamuFinishDescription ${LANG_ENGLISH} "Select Finish to close setup. You can open Pamu now or from the Start menu later."
  LangString PamuDirectoryNote ${LANG_SIMPCHINESE} "选择为当前 Windows 用户安装 Pamu 的位置。线程和设置保存在你的用户数据目录。"
  LangString PamuInvalidDirectory ${LANG_SIMPCHINESE} "请选择可写入的安装目录，例如 D:\Apps\Pamu。"
  LangString PamuCheckRuntime ${LANG_SIMPCHINESE} "检查 WebView2 运行环境"
  LangString PamuCopyFiles ${LANG_SIMPCHINESE} "复制 Pamu 程序和随包资源"
  LangString PamuRegisterApplication ${LANG_SIMPCHINESE} "在 Windows 中登记 Pamu"
  LangString PamuPrepareShortcuts ${LANG_SIMPCHINESE} "配置快捷方式"
  LangString PamuFinishTitle ${LANG_SIMPCHINESE} "Pamu 安装完成"
  LangString PamuFinishDescription ${LANG_SIMPCHINESE} "点击「完成」关闭向导。也可以稍后从开始菜单打开 Pamu。"
!macroend

; Keeps automated installs and updates on the destination already resolved by Tauri.
Function PamuSkipDirectory
  ${If} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    Abort
  ${EndIf}
FunctionEnd

!macro PamuDirectoryCallbacks
  ; Validates the native input even before NSIS commits its text to $INSTDIR.
  Function PamuValidateDirectory
    ${NSD_GetText} $mui.DirectoryPage.Directory $0
    System::Call 'shlwapi::PathIsRelativeW(w r0) i.r1'
    ${If} $0 == ""
    ${OrIf} $1 != 0
      Goto invalid
    ${EndIf}

    ; Resolve the path before creating a directory that does not exist yet.
    System::Call 'kernel32::GetFullPathNameW(w r0, i ${NSIS_MAX_STRLEN}, w .r2, p 0) i.r1'
    ${If} $1 == 0
    ${OrIf} $1 >= ${NSIS_MAX_STRLEN}
      Goto invalid
    ${EndIf}
    System::Call 'shlwapi::PathIsRootW(w r2) i.r1'
    ${IfThen} $1 != 0 ${|} Goto invalid ${|}

    ClearErrors
    CreateDirectory "$2"
    ${IfThen} ${Errors} ${|} Goto invalid ${|}
    GetTempFileName $1 "$2"
    ${IfThen} ${Errors} ${|} Goto invalid ${|}
    Delete "$1"
    ${NSD_SetText} $mui.DirectoryPage.Directory "$2"
    StrCpy $INSTDIR "$2"
    Return

    invalid:
      MessageBox MB_OK|MB_ICONEXCLAMATION "$(PamuInvalidDirectory)"
      ${NSD_SetFocus} $mui.DirectoryPage.Directory
      Abort
  FunctionEnd
!macroend

!macro PamuFinishCallbacks
  ; Replaces the stock sidebar artwork with the setup executable's own icon.
  Function PamuShowFinish
    ShowWindow $mui.FinishPage.Image ${SW_HIDE}
    nsDialogs::CreateControl STATIC "${DEFAULT_STYLES}|${SS_ICON}|${SS_CENTERIMAGE}" 0 0u 0u 109u 193u ""
    Pop $0
    SetCtlColors $0 "" "${PAMU_SIDEBAR_COLOR}"
    ; Scale the icon in pixels so dialog font metrics preserve its aspect ratio.
    System::Call 'user32::GetDpiForWindow(p r0) i.r1'
    System::Call 'kernel32::MulDiv(i 80, i r1, i 96) i.r1'
    System::Call 'kernel32::GetModuleHandleW(p 0) p.r2'
    System::Call 'user32::LoadImageW(p r2, p 103, i ${IMAGE_ICON}, i r1, i r1, i 0) p.s'
    Pop $PamuFinishIconImage
    SendMessage $0 ${STM_SETIMAGE} ${IMAGE_ICON} $PamuFinishIconImage
  FunctionEnd

  ; Releases the original icon after the completion page is acknowledged.
  Function PamuLeaveFinish
    ${NSD_FreeIcon} $PamuFinishIconImage
  FunctionEnd
!macroend

!include /CHARSET=UTF8 "${__FILEDIR__}\..\..\windows\hooks.nsi"
