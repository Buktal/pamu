; Pamu ownership hooks for the official Tauri v2 NSIS installer.
; Referenced directly by `bundle.windows.nsis.installerHooks` in `tauri.windows.conf.json`.
;
; Guarantees:
; 1. NSIS_HOOK_PREINSTALL blocks installation if `$INSTDIR` overlaps Pamu's user data directory
;    (`$APPDATA\win.buktal.pamu` or `$LOCALAPPDATA\win.buktal.pamu`) in either direction
;    (exact match, child directory, or parent directory such as `$APPDATA`) with strict `\` path
;    boundary checks so sibling names like `win.buktal.pamu-custom` are not falsely rejected.
; 2. NSIS_HOOK_PREUNINSTALL records whether app-data cleanup was requested via the interactive
;    checkbox or official `/DELETEAPPDATA` state (`$DeleteAppDataCheckboxState = 1`, when `$UpdateMode <> 1`) into
;    `$PamuShouldCleanData`, then resets `$DeleteAppDataCheckboxState` to `0` so Tauri's built-in
;    `RmDir /r "$APPDATA\${BUNDLEID}"` never blindly destroys Managed Worktrees (`worktrees\`).
; 3. NSIS_HOOK_POSTUNINSTALL runs AFTER Tauri's `CheckIfAppIsRunning` has closed any running
;    `pamu.exe` (releasing SQLite/file locks) and removes ONLY Pamu-owned database, backup,
;    attachment, cache, log, provider-profile, antigravity-tmp, secret, and WebView2 entries while
;    never following NTFS junctions/symlinks (preserving external `~/.gemini/skills`, `worktrees\`,
;    external workspaces, CLI binaries, and external credentials such as `~/.claude`, `~/.codex`).

Var PamuShouldCleanData

; Recursively removes a directory while NEVER traversing NTFS junctions or directory symlinks.
; Reparse points are unlinked in-place without touching their target directory or files.
Function un.PamuRemoveDirSafe
  Exch $R0 ; target directory path
  Push $R1 ; masked attribute bits
  Push $R2 ; FindFirst handle
  Push $R3 ; entry name
  Push $R4 ; child full path
  Push $R5 ; raw Win32 file attributes

  System::Call 'kernel32::GetFileAttributesW(w R0) i .R5'
  ${If} $R5 = -1
    Goto pamu_rmdir_done
  ${EndIf}

  ; FILE_ATTRIBUTE_REPARSE_POINT (0x0400): unlink the junction/symlink itself without descending.
  IntOp $R1 $R5 & 0x0400
  ${If} $R1 <> 0
    RMDir "$R0"
    Goto pamu_rmdir_done
  ${EndIf}

  FindFirst $R2 $R3 "$R0\*"
  ${DoWhile} $R3 != ""
    ${If} $R3 != "."
    ${AndIf} $R3 != ".."
      StrCpy $R4 "$R0\$R3"
      System::Call 'kernel32::GetFileAttributesW(w R4) i .R5'
      ${If} $R5 <> -1
        IntOp $R1 $R5 & 0x0400
        ${If} $R1 <> 0
          ; Never follow reparse points; remove junction/dir symlink or file symlink entry only.
          RMDir "$R4"
          Delete "$R4"
        ${Else}
          IntOp $R1 $R5 & 0x0010 ; FILE_ATTRIBUTE_DIRECTORY
          ${If} $R1 <> 0
            Push "$R4"
            Call un.PamuRemoveDirSafe
          ${Else}
            SetFileAttributes "$R4" NORMAL
            Delete "$R4"
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
    FindNext $R2 $R3
  ${Loop}
  FindClose $R2

  RMDir "$R0"

pamu_rmdir_done:
  Pop $R5
  Pop $R4
  Pop $R3
  Pop $R2
  Pop $R1
  Pop $R0
FunctionEnd

!macro PAMU_REMOVE_DIR_SAFE DIR_PATH
  Push "${DIR_PATH}"
  Call un.PamuRemoveDirSafe
!macroend

!macro PAMU_REJECT_DIR_OVERLAP INST_NORM DATA_DIR
  StrCpy $R5 "${INST_NORM}\"
  StrCpy $R6 "${DATA_DIR}\"
  StrLen $R7 "$R5"
  StrLen $R8 "$R6"

  ; Case A: `$INSTDIR` is equal to or nested inside `${DATA_DIR}`.
  StrCpy $R9 "$R5" $R8
  ${If} $R9 == "$R6"
    MessageBox MB_ICONSTOP|MB_OK "Pamu cannot be installed inside its user data directory (${DATA_DIR}). Please choose a separate program folder." /SD IDOK
    Abort
  ${EndIf}

  ; Case B: `${DATA_DIR}` is nested inside `$INSTDIR` (e.g., `$INSTDIR = $APPDATA`).
  StrCpy $R9 "$R6" $R7
  ${If} $R9 == "$R5"
    MessageBox MB_ICONSTOP|MB_OK "Pamu installation folder ($INSTDIR) cannot enclose its user data directory (${DATA_DIR}). Please choose a separate program folder." /SD IDOK
    Abort
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Canonicalize `$INSTDIR` (resolving `/`, `.`, `..`) and strip all trailing backslashes.
  StrCpy $R0 "$INSTDIR"
  System::Call 'kernel32::GetFullPathNameW(w R0, i ${NSIS_MAX_STRLEN}, t .R1, p 0) i .R2'
  ${If} $R2 > 0
    StrCpy $R0 "$R1"
  ${EndIf}
  ${Do}
    StrCpy $R1 "$R0" 1 -1
    ${If} $R1 != "\"
      ${ExitDo}
    ${EndIf}
    StrCpy $R0 "$R0" -1
  ${Loop}

  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$APPDATA\win.buktal.pamu"
  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$LOCALAPPDATA\win.buktal.pamu"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $PamuShouldCleanData 0

  ; Consume the official checkbox state, including `/DELETEAPPDATA`, only outside upgrades.
  ${If} $UpdateMode <> 1
  ${AndIf} $DeleteAppDataCheckboxState = 1
    StrCpy $PamuShouldCleanData 1
    ; Defer owned-data cleanup until after Pamu closes, preserving managed Worktrees.
    StrCpy $DeleteAppDataCheckboxState 0
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $PamuShouldCleanData = 1
  ${AndIf} $UpdateMode <> 1
    ; Clean install registry keys normally handled by Tauri's built-in DeleteAppData block.
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    ; Clean Pamu-owned Roaming AppData files and subdirectories while preserving `worktrees\`.
    Delete "$APPDATA\win.buktal.pamu\agent.sqlite3"
    Delete "$APPDATA\win.buktal.pamu\agent.sqlite3-wal"
    Delete "$APPDATA\win.buktal.pamu\agent.sqlite3-shm"
    Delete "$APPDATA\win.buktal.pamu\agent.sqlite3-journal"
    Delete "$APPDATA\win.buktal.pamu\agent.sqlite3.corrupt-*"
    Delete "$APPDATA\win.buktal.pamu\.pamu-backup-*"
    Delete "$APPDATA\win.buktal.pamu\*.tmp"
    Delete "$APPDATA\win.buktal.pamu\running"
    Delete "$APPDATA\win.buktal.pamu\settings.json"
    Delete "$APPDATA\win.buktal.pamu\settings.json.corrupt-*"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\backups"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\attachments"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\cache"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\logs"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\providers"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$APPDATA\win.buktal.pamu\antigravity-tmp"
    Delete "$APPDATA\win.buktal.pamu\secrets.enc"
    ; Remove top directory only if completely empty (keeps `worktrees\` intact if present).
    RMDir "$APPDATA\win.buktal.pamu"

    ; Clean Pamu-owned Local AppData logs, cache, and WebView2 profile while preserving `worktrees\` if present.
    !insertmacro PAMU_REMOVE_DIR_SAFE "$LOCALAPPDATA\win.buktal.pamu\logs"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$LOCALAPPDATA\win.buktal.pamu\cache"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$LOCALAPPDATA\win.buktal.pamu\EBWebView"
    RMDir "$LOCALAPPDATA\win.buktal.pamu"
  ${EndIf}
!macroend
