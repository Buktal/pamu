; Pamu ownership hooks for the official Tauri v2 NSIS installer.
; Referenced directly by `bundle.windows.nsis.installerHooks` in `tauri.windows.conf.json`.
;
; Guarantees:
; 1. NSIS_HOOK_PREINSTALL blocks installation if `$INSTDIR` overlaps Pamu's business data directory
;    (`$PROFILE\.pamu\data`) or WebView2 cache directory (`$LOCALAPPDATA\pamu-webview`) in either
;    direction (exact match, child directory, or parent directory) with strict `\` path boundary
;    checks so sibling names like `pamu-custom` are not falsely rejected.
;    `$LOCALAPPDATA\Pamu` is intentionally the default NSIS install folder and holds no user data.
; 2. NSIS_HOOK_PREUNINSTALL records whether app-data cleanup was requested via the interactive
;    checkbox or official `/DELETEAPPDATA` state (`$DeleteAppDataCheckboxState = 1`, when `$UpdateMode <> 1`) into
;    `$PamuShouldCleanData`, then resets `$DeleteAppDataCheckboxState` to `0` so Tauri's built-in
;    `RmDir /r "$APPDATA\${BUNDLEID}"` never blindly destroys Managed Worktrees (`worktrees\`) or
;    development data (`dev\`).
; 3. NSIS_HOOK_POSTUNINSTALL runs AFTER Tauri's `CheckIfAppIsRunning` has closed any running
;    `pamu.exe` (releasing SQLite/file locks), unconditionally removes Pamu-owned Windows login
;    autostart registry values (`HKCU\...\Run` and `StartupApproved\Run` for `${PRODUCTNAME}`)
;    on non-upgrade full uninstall (`$UpdateMode <> 1`) without touching other applications, and
;    when data cleanup was selected removes ONLY Pamu-owned database, backup,
;    attachment, cache, log, provider-profile, antigravity-tmp, secret, and WebView2 entries while
;    never following NTFS junctions/symlinks (preserving external `~/.gemini/skills`, `.pamu\worktrees\`,
;    `.pamu\dev\`, external workspaces, CLI binaries, and external credentials such as `~/.claude`, `~/.codex`).

Var PamuShouldCleanData

; Removes a directory via Windows native `rd /s /q` (which unlinks NTFS junctions/symlinks without
; traversing targets) inside `nsExec::Exec` so no console window flashes during uninstall.
!macro PAMU_REMOVE_DIR_SAFE DIR_PATH
  nsExec::Exec '"$SYSDIR\cmd.exe" /d /c if exist "${DIR_PATH}" rd /s /q "${DIR_PATH}"'
  Pop $R0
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

  ; Case B: `${DATA_DIR}` is nested inside `$INSTDIR` (e.g., `$INSTDIR = $PROFILE`).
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

  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$PROFILE\.pamu\data"
  !insertmacro PAMU_REJECT_DIR_OVERLAP "$R0" "$LOCALAPPDATA\pamu-webview"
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
  ; Remove Pamu-owned Windows login autostart entries on non-upgrade full uninstall without touching other apps.
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "${PRODUCTNAME}"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "${PRODUCTNAME}"
  ${EndIf}

  ${If} $PamuShouldCleanData = 1
  ${AndIf} $UpdateMode <> 1
    ; Clean install registry keys normally handled by Tauri's built-in DeleteAppData block.
    DeleteRegKey SHCTX "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    DeleteRegValue HKCU "${MANUPRODUCTKEY}" "Installer Language"
    DeleteRegKey /ifempty HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"

    SetShellVarContext current
    ; Clean Pamu-owned business data files and subdirectories under `$PROFILE\.pamu\data`
    ; plus WebView2 cache under `$LOCALAPPDATA\pamu-webview`, preserving `.pamu\worktrees\` and `.pamu\dev\`.
    Delete "$PROFILE\.pamu\data\agent.sqlite3"
    Delete "$PROFILE\.pamu\data\agent.sqlite3-wal"
    Delete "$PROFILE\.pamu\data\agent.sqlite3-shm"
    Delete "$PROFILE\.pamu\data\agent.sqlite3-journal"
    Delete "$PROFILE\.pamu\data\agent.sqlite3.corrupt-*"
    Delete "$PROFILE\.pamu\data\.pamu-backup-*"
    Delete "$PROFILE\.pamu\data\*.tmp"
    Delete "$PROFILE\.pamu\data\running"
    Delete "$PROFILE\.pamu\data\settings.json"
    Delete "$PROFILE\.pamu\data\settings.json.backup-*"
    Delete "$PROFILE\.pamu\data\settings.json.corrupt-*"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\backups"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\attachments"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\cache"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\logs"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\providers"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$PROFILE\.pamu\data\antigravity-tmp"
    Delete "$PROFILE\.pamu\data\secrets.enc"
    !insertmacro PAMU_REMOVE_DIR_SAFE "$LOCALAPPDATA\pamu-webview"
    ; Remove parent directories only if completely empty (keeps `.pamu\worktrees\` and `.pamu\dev\` intact).
    RMDir "$PROFILE\.pamu\data"
    RMDir "$PROFILE\.pamu"
  ${EndIf}
!macroend
