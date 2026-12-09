//! Unit tests for installer source classification, read-only manager degradation,
//! and sibling vs `PATH`-fallback package manager resolution across Windows and Unix.

use std::fs;

use super::*;

/// Verifies all 5 high-confidence in-place upgrade sources are classified accurately.
#[test]
fn classifies_all_five_high_confidence_upgrade_sources() {
    // 1a. CLI self-update: Claude native
    let claude = classify_installation(
        BuiltinDriver::Claude,
        "/Users/dev/.local/bin/claude",
        "/Users/dev/.local/share/claude/versions/2.1.0",
        TargetPlatform::MacOs,
        None,
    );
    assert_eq!(claude.source, InstallSourceKind::CliSelfUpdate);
    assert_eq!(claude.recommended_action, RecommendedInstallAction::Upgrade);
    assert!(!claude.requires_node_version_check);
    assert_eq!(
        claude.upgrade_command.as_ref().unwrap().args,
        vec!["update"]
    );

    // 1b. CLI self-update: Antigravity native
    let agy = classify_installation(
        BuiltinDriver::Antigravity,
        r"C:\Users\dev\AppData\Local\agy\bin\agy.exe",
        r"C:\Users\dev\AppData\Local\agy\bin\agy.exe",
        TargetPlatform::Windows,
        None,
    );
    assert_eq!(agy.source, InstallSourceKind::CliSelfUpdate);
    assert_eq!(agy.upgrade_command.as_ref().unwrap().args, vec!["update"]);

    // 1c. CLI self-update: OpenCode native Unix uses `opencode upgrade`
    let oc = classify_installation(
        BuiltinDriver::OpenCode,
        "/home/dev/.opencode/bin/opencode",
        "/home/dev/.opencode/bin/opencode",
        TargetPlatform::Linux,
        None,
    );
    assert_eq!(oc.source, InstallSourceKind::CliSelfUpdate);
    assert_eq!(oc.upgrade_command.as_ref().unwrap().args, vec!["upgrade"]);

    // 1d. CLI self-update: Standalone Codex re-runs official installer (NEVER `codex update`)
    let codex = classify_installation(
        BuiltinDriver::Codex,
        "/Users/dev/.local/bin/codex",
        "/Users/dev/.codex/packages/standalone/releases/0.40.0-aarch64/codex",
        TargetPlatform::MacOs,
        None,
    );
    assert_eq!(codex.source, InstallSourceKind::CliSelfUpdate);
    let codex_cmd = codex.upgrade_command.unwrap();
    assert_eq!(codex_cmd.program, "bash");
    assert!(codex_cmd.args[1].contains("chatgpt.com/codex/install.sh"));
    assert!(
        codex_cmd
            .env
            .contains(&("CODEX_NON_INTERACTIVE".into(), "1".into()))
    );
    assert!(
        codex_cmd
            .env
            .contains(&("CODEX_INSTALL_DIR".into(), "/Users/dev/.local/bin".into()))
    );
    assert!(
        codex_cmd
            .env
            .contains(&("CODEX_HOME".into(), "/Users/dev/.codex".into()))
    );

    // 1e. CLI self-update: Pi native
    let pi_native = classify_installation(
        BuiltinDriver::Pi,
        "/home/dev/.local/bin/pi",
        "/home/dev/.local/bin/pi",
        TargetPlatform::Linux,
        None,
    );
    assert_eq!(pi_native.source, InstallSourceKind::CliSelfUpdate);
    assert_eq!(pi_native.upgrade_command.unwrap().args, vec!["update"]);

    // 2. npm global (requires Node pre-check!)
    let npm_pi = classify_installation(
        BuiltinDriver::Pi,
        r"C:\Users\dev\AppData\Roaming\npm\pi.cmd",
        r"C:\Users\dev\AppData\Roaming\npm\node_modules\@earendil-works\pi-coding-agent\bin\pi.js",
        TargetPlatform::Windows,
        None,
    );
    assert_eq!(npm_pi.source, InstallSourceKind::NpmGlobal);
    assert!(npm_pi.requires_node_version_check);
    let npm_cmd = npm_pi.upgrade_command.unwrap();
    assert_eq!(npm_cmd.program, "npm.cmd");
    assert_eq!(
        npm_cmd.args,
        vec!["install", "-g", "@earendil-works/pi-coding-agent@latest"]
    );

    // 3. pnpm global (requires Node pre-check!)
    let pnpm_codex = classify_installation(
        BuiltinDriver::Codex,
        "/Users/dev/Library/pnpm/codex",
        "/Users/dev/Library/pnpm/global/5/node_modules/@openai/codex/bin/codex.js",
        TargetPlatform::MacOs,
        Some("/Users/dev/Library/pnpm"),
    );
    assert_eq!(pnpm_codex.source, InstallSourceKind::PnpmGlobal);
    assert!(pnpm_codex.requires_node_version_check);
    assert_eq!(
        pnpm_codex.upgrade_command.unwrap().args,
        vec!["add", "-g", "@openai/codex@latest"]
    );

    // 4. bun global (skips Node pre-check)
    let bun_oc = classify_installation(
        BuiltinDriver::OpenCode,
        "/home/dev/.bun/bin/opencode",
        "/home/dev/.bun/install/global/node_modules/opencode-ai/bin/opencode",
        TargetPlatform::Linux,
        None,
    );
    assert_eq!(bun_oc.source, InstallSourceKind::BunGlobal);
    assert!(!bun_oc.requires_node_version_check);
    assert_eq!(
        bun_oc.upgrade_command.unwrap().args,
        vec!["add", "-g", "opencode-ai@latest"]
    );

    // 5a. macOS Homebrew Formula
    let brew_formula = classify_installation(
        BuiltinDriver::OpenCode,
        "/opt/homebrew/bin/opencode",
        "/opt/homebrew/Cellar/opencode/2.0.1/bin/opencode",
        TargetPlatform::MacOs,
        None,
    );
    assert_eq!(brew_formula.source, InstallSourceKind::HomebrewFormula);
    assert!(!brew_formula.requires_node_version_check);
    let brew_cmd = brew_formula.upgrade_command.unwrap();
    assert_eq!(brew_cmd.program, "/opt/homebrew/bin/brew");
    assert_eq!(brew_cmd.args, vec!["upgrade", "opencode"]);

    // 5b. macOS Homebrew Cask
    let brew_cask = classify_installation(
        BuiltinDriver::Codex,
        "/opt/homebrew/bin/codex",
        "/opt/homebrew/Caskroom/codex/0.40.0/bin/codex",
        TargetPlatform::MacOs,
        None,
    );
    assert_eq!(brew_cask.source, InstallSourceKind::HomebrewCask);
    let cask_cmd = brew_cask.upgrade_command.unwrap();
    assert_eq!(cask_cmd.program, "/opt/homebrew/bin/brew");
    assert_eq!(cask_cmd.args, vec!["upgrade", "--cask", "codex"]);
}

/// Verifies Nix, WinGet, Chocolatey, MacPorts, OpenCode Desktop, and unknown paths degrade to honest read-only guidance.
#[test]
fn degrades_read_only_managers_and_unknown_paths_without_installing_duplicates() {
    let cases = [
        (
            BuiltinDriver::Claude,
            "/run/current-system/sw/bin/claude",
            "/nix/store/abcd1234-claude-code/bin/claude",
            TargetPlatform::Linux,
            "Nix",
            "nix profile upgrade",
        ),
        (
            BuiltinDriver::Claude,
            r"C:\Users\dev\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe",
            r"C:\Users\dev\AppData\Local\Microsoft\WinGet\Packages\Anthropic.ClaudeCode\claude.exe",
            TargetPlatform::Windows,
            "WinGet",
            "winget upgrade Anthropic.ClaudeCode",
        ),
        (
            BuiltinDriver::OpenCode,
            r"C:\ProgramData\chocolatey\bin\opencode.exe",
            r"C:\ProgramData\chocolatey\lib\opencode\tools\opencode.exe",
            TargetPlatform::Windows,
            "Chocolatey",
            "choco upgrade opencode",
        ),
        (
            BuiltinDriver::Codex,
            "/opt/local/bin/codex",
            "/opt/local/bin/codex",
            TargetPlatform::MacOs,
            "MacPorts",
            "sudo port upgrade codex",
        ),
        (
            BuiltinDriver::OpenCode,
            "/Applications/OpenCode.app/Contents/MacOS/opencode",
            "/Applications/OpenCode.app/Contents/MacOS/opencode",
            TargetPlatform::MacOs,
            "OpenCode Desktop",
            "OpenCode Desktop",
        ),
        (
            BuiltinDriver::Codex,
            "/opt/custom-vendor/bin/codex",
            "/opt/custom-vendor/bin/codex",
            TargetPlatform::Linux,
            "Manual",
            "npm install -g @openai/codex@latest",
        ),
    ];

    for (driver, bin, real, platform, expected_manager, expected_cmd_fragment) in cases {
        let result = classify_installation(driver, bin, real, platform, None);
        assert_eq!(result.source, InstallSourceKind::ManualExternal, "{bin}");
        assert_eq!(
            result.recommended_action,
            RecommendedInstallAction::ManualOnly,
            "{bin}"
        );
        assert!(
            result.upgrade_command.is_none(),
            "must never generate duplicate install command for {bin}"
        );
        let guidance = result.manual_guidance.expect("manual guidance expected");
        assert_eq!(guidance.manager, expected_manager);
        assert!(
            guidance.command.contains(expected_cmd_fragment),
            "expected '{}' in '{}'",
            expected_cmd_fragment,
            guidance.command
        );
    }
}

/// Verifies npm/pnpm/bun global upgrades prefer `<bin_dir>/<tool>` when it exists on disk
/// and fall back to resolving via `PATH` when the global prefix is separate (Windows & Unix).
#[test]
fn package_manager_resolution_prefers_sibling_and_falls_back_to_path() {
    let dir = tempfile::tempdir().unwrap();
    let appdata_npm = dir.path().join("appdata-npm");
    let nodejs_dir = dir.path().join("nodejs");
    let custom_prefix = dir.path().join("custom-prefix");
    let unix_path_bin = dir.path().join("usr-local-bin");
    fs::create_dir_all(&appdata_npm).unwrap();
    fs::create_dir_all(&nodejs_dir).unwrap();
    fs::create_dir_all(&custom_prefix).unwrap();
    fs::create_dir_all(&unix_path_bin).unwrap();

    // Windows PATH fallback: `%APPDATA%\npm\pi.cmd` has NO sibling `npm.cmd`; `npm.cmd` is in `nodejs`.
    let win_npm = nodejs_dir.join("npm.cmd");
    fs::write(&win_npm, "@echo off\r\n").unwrap();
    let win_path_env = env::join_paths([&nodejs_dir]).unwrap();

    let mut win_classified = classify_installation(
        BuiltinDriver::Pi,
        &appdata_npm.join("pi.cmd").to_string_lossy(),
        &appdata_npm
            .join("node_modules")
            .join("@earendil-works")
            .join("pi-coding-agent")
            .join("bin")
            .join("pi.js")
            .to_string_lossy(),
        TargetPlatform::Windows,
        None,
    );
    apply_package_manager_resolution(
        &mut win_classified,
        TargetPlatform::Windows,
        Some(&win_path_env),
    );
    let win_cmd = win_classified.upgrade_command.as_ref().unwrap();
    assert_eq!(PathBuf::from(&win_cmd.program), win_npm);
    assert_eq!(
        win_cmd.prepend_path_dir.as_deref().map(Path::new),
        Some(nodejs_dir.as_path())
    );
    assert_eq!(
        win_classified.anchor_bin_dir.as_deref().map(Path::new),
        Some(nodejs_dir.as_path())
    );

    // Windows sibling preference: if `<bin_dir>\bun.exe` exists, prefer it over PATH.
    let sibling_bun = appdata_npm.join("bun.exe");
    let path_bun = nodejs_dir.join("bun.exe");
    fs::write(&sibling_bun, "stub").unwrap();
    fs::write(&path_bun, "stub").unwrap();
    let (resolved_bun, resolved_bun_dir) = resolve_package_manager_tool(
        Some(&appdata_npm.to_string_lossy()),
        "bun",
        TargetPlatform::Windows,
        Some(&win_path_env),
    );
    assert_eq!(PathBuf::from(&resolved_bun), sibling_bun);
    assert_eq!(
        resolved_bun_dir.as_deref().map(Path::new),
        Some(appdata_npm.as_path())
    );

    // Unix PATH fallback: custom prefix without sibling `pnpm` resolves from PATH.
    let unix_pnpm = unix_path_bin.join("pnpm");
    fs::write(&unix_pnpm, "#!/bin/sh\n").unwrap();
    let unix_path_env = env::join_paths([&unix_path_bin]).unwrap();
    let (resolved_pnpm, resolved_pnpm_dir) = resolve_package_manager_tool(
        Some(&custom_prefix.to_string_lossy()),
        "pnpm",
        TargetPlatform::Linux,
        Some(&unix_path_env),
    );
    assert_eq!(PathBuf::from(&resolved_pnpm), unix_pnpm);
    assert_eq!(
        resolved_pnpm_dir.as_deref().map(Path::new),
        Some(unix_path_bin.as_path())
    );

    // Unix sibling preference: when sibling `npm` exists in prefix, prefer it over PATH.
    let sibling_unix_npm = custom_prefix.join("npm");
    let path_unix_npm = unix_path_bin.join("npm");
    fs::write(&sibling_unix_npm, "#!/bin/sh\n").unwrap();
    fs::write(&path_unix_npm, "#!/bin/sh\n").unwrap();
    let (resolved_unix_npm, _) = resolve_package_manager_tool(
        Some(&custom_prefix.to_string_lossy()),
        "npm",
        TargetPlatform::MacOs,
        Some(&unix_path_env),
    );
    assert_eq!(PathBuf::from(&resolved_unix_npm), sibling_unix_npm);
}
