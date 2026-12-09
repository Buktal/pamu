; Pamu Windows NSIS official Tauri v2 installer hooks (ADR 0017).
; Wired via `installer/windows/setup.nsh` (referenced by `bundle.windows.nsis.installerHooks` in `tauri.windows.conf.json`).
;
; Guarantees:
; 1. NSIS_HOOK_PREINSTALL blocks installation if `$INSTDIR` overlaps Pamu's user data directory
;    (`$APPDATA\win.buktal.pamu` or `$LOCALAPPDATA\win.buktal.pamu`) in either direction
;    (exact match, child directory, or parent directory such as `$APPDATA`) with strict `\` path
;    boundary checks so sibling names like `win.buktal.pamu-custom` are not falsely rejected.
; 2. NSIS_HOOK_PREUNINSTALL records whether app-data cleanup was requested via the interactive
;    checkbox (`$DeleteAppDataCheckboxState = 1`) or silent `/R` (when `$UpdateMode <> 1`) into
;    `$PamuShouldCleanData`, then resets `$DeleteAppDataCheckboxState` to `0` so Tauri's built-in
;    `RmDir /r "$APPDATA\${BUNDLEID}"` never blindly destroys Managed Worktrees (`worktrees\`).
; 3. NSIS_HOOK_POSTUNINSTALL runs AFTER Tauri's `CheckIfAppIsRunning` has closed any running
;    `pamu.exe` (releasing SQLite/file locks) and removes ONLY Pamu-owned database, backup,
;    attachment, cache, log, secret, and WebView2 entries while preserving `worktrees\` and never
;    touching external workspaces, CLI binaries, or external credentials (`~/.claude`, `~/.codex`).

Var PamuShouldCleanData

!macro PAMU_REJECT_DIR_OVERLAP INST_NORM DATA_DIR
  StrCpy $R5 "${INST_NORM}\"
  StrCpy $R6 "${DATA_DIR}\"
  StrLen $R7 "$R5"
  StrLen $R8 "$R6"

  ; Case A: `$INSTDIR` is equal to or nested inside `${DATA_DIR}`.
  StrCpy $R9 "$R5" $R8
  ${If} $R9 == "$R6"
    MessageBox MB_ICONSTOP|MB_OK "Pamu cannot be installed inside its user data directory (${DATA_DIR}). Please choose a separate program folder."
    Abort
  ${EndIf}

  ; Case B: `${DATA_DIR}` is nested inside `$INSTDIR` (e.g., `$INSTDIR = $APPDATA`).
  StrCpy $R9 "$R6" $R7
  ${If} $R9 == "$R5"
    MessageBox MB_ICONSTOP|MB_OK "Pamu installation folder ($INSTDIR) cannot enclose its user data directory (${DATA_DIR}). Please choose a separate program folder."
    Abort
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Strip any single trailing backslash from `$INSTDIR` before path-boundary comparison.
  StrCpy $R0 "$INSTDIR"
  StrCpy $R1 "$R0" 1 -1
  ${If} $R1 == "\"
    StrCpy $R0 "$R0" -1
  ${EndIf}

  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$APPDATA\win.buktal.pamu"
  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$LOCALAPPDATA\win.buktal.pamu"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  StrCpy $PamuShouldCleanData 0

  ; Capture explicit interactive checkbox or silent `/R` cleanup intent (never during upgrades).
  ${If} $UpdateMode <> 1
    ${If} $DeleteAppDataCheckboxState = 1
      StrCpy $PamuShouldCleanData 1
    ${Else}
      ClearErrors
      ${GetOptions} $CMDLINE "/R" $R1
      ${IfNot} ${Errors}
        StrCpy $PamuShouldCleanData 1
      ${EndIf}
    ${EndIf}
  ${EndIf}

  ; Bypass Tauri's built-in `RmDir /r "$APPDATA\${BUNDLEID}"` so `worktrees\` is never wiped;
  ; surgical cleanup runs in `NSIS_HOOK_POSTUNINSTALL` after `CheckIfAppIsRunning` closes Pamu.
  ${If} $PamuShouldCleanData = 1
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
    Delete "$APPDATA\win.buktal.pamu\agent.lock"
    Delete "$APPDATA\win.buktal.pamu\run.marker"
    Delete "$APPDATA\win.buktal.pamu\settings.json"
    Delete "$APPDATA\win.buktal.pamu\settings.json.corrupt-*"
    RMDir /r "$APPDATA\win.buktal.pamu\backups"
    RMDir /r "$APPDATA\win.buktal.pamu\attachments"
    RMDir /r "$APPDATA\win.buktal.pamu\cache"
    RMDir /r "$APPDATA\win.buktal.pamu\logs"
    Delete "$APPDATA\win.buktal.pamu\secrets.enc"
    ; Remove top directory only if completely empty (keeps `worktrees\` intact if present).
    RMDir "$APPDATA\win.buktal.pamu"

    ; Clean Pamu-owned Local AppData logs, cache, and WebView2 profile while preserving `worktrees\` if present.
    RMDir /r "$LOCALAPPDATA\win.buktal.pamu\logs"
    RMDir /r "$LOCALAPPDATA\win.buktal.pamu\cache"
    RMDir /r "$LOCALAPPDATA\win.buktal.pamu\EBWebView"
    RMDir "$LOCALAPPDATA\win.buktal.pamu"
  ${EndIf}
!macroend
