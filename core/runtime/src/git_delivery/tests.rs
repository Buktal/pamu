//! Unit tests for `git_delivery`: per-segment `/` Compare URL encoding,
//! cached 1-second `ssh -G` host alias resolution, timeout enforcement, and LRU eviction.

use std::{
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    time::{Duration, Instant},
};

use pamu_platform::process::find_executable_in_path;

use super::{
    ParsedRemoteRepository, PullRequestForgeKind, SSH_CONFIG_RESOLVE_TIMEOUT_MS,
    SSH_HOST_ALIAS_CACHE_MAX_ENTRIES, build_compare_url, build_compare_url_for_head,
    ssh_alias::{
        SshHostAliasCache, fold_canonical_ssh_hostname, is_safe_ssh_host_alias,
        parse_ssh_g_hostname, run_ssh_g_probe,
    },
};

/// Verifies Compare URLs encode branch path segments individually while preserving `/` separators
/// on path-based forges (GitHub/GHE/Gitea/Unknown) and keeping query values fully encoded on GitLab/Bitbucket.
#[test]
fn compare_urls_preserve_slash_separators_per_segment_in_paths_and_encode_special_chars() {
    let github = ParsedRemoteRepository {
        host: "github.com".into(),
        repository_key: "Buktal/pamu".into(),
        forge_kind: PullRequestForgeKind::GitHub,
    };
    assert_eq!(
        build_compare_url(&github, Some("release/v1.0"), "feat/git delivery#1?x").as_deref(),
        Some(
            "https://github.com/Buktal/pamu/compare/release/v1.0...feat/git%20delivery%231%3Fx?expand=1"
        )
    );
    assert_eq!(
        build_compare_url_for_head(&github, Some("main"), Some("fork-owner"), "feat/a/b")
            .as_deref(),
        Some("https://github.com/Buktal/pamu/compare/main...fork-owner:feat/a/b?expand=1")
    );

    let gitea = ParsedRemoteRepository {
        host: "codeberg.org".into(),
        repository_key: "alice/demo".into(),
        forge_kind: PullRequestForgeKind::Gitea,
    };
    assert_eq!(
        build_compare_url(&gitea, Some("release/2.0"), "fix/bug #42").as_deref(),
        Some("https://codeberg.org/alice/demo/compare/release/2.0...fix/bug%20%2342")
    );

    let unknown = ParsedRemoteRepository {
        host: "git.internal.corp".into(),
        repository_key: "team/app".into(),
        forge_kind: PullRequestForgeKind::Unknown,
    };
    assert_eq!(
        build_compare_url(&unknown, Some("main"), "feat/sub/path").as_deref(),
        Some("https://git.internal.corp/team/app/compare/main...feat/sub/path")
    );

    let gitlab = ParsedRemoteRepository {
        host: "gitlab.com".into(),
        repository_key: "org/sub/app".into(),
        forge_kind: PullRequestForgeKind::GitLab,
    };
    assert_eq!(
        build_compare_url(&gitlab, Some("release/v1"), "feat/pr").as_deref(),
        Some(
            "https://gitlab.com/org/sub/app/-/merge_requests/new?merge_request%5Bsource_branch%5D=feat%2Fpr&merge_request%5Btarget_branch%5D=release%2Fv1"
        )
    );

    let bitbucket = ParsedRemoteRepository {
        host: "bitbucket.org".into(),
        repository_key: "org/repo".into(),
        forge_kind: PullRequestForgeKind::Bitbucket,
    };
    assert_eq!(
        build_compare_url(&bitbucket, Some("main"), "feat/x").as_deref(),
        Some("https://bitbucket.org/org/repo/pull-requests/new?source=feat%2Fx&dest=main")
    );
}

/// Verifies `SshHostAliasCache` caches hits & misses, enforces bounded 64-entry LRU eviction,
/// parses `ssh -G` output cleanly, folds `ssh.github.com`, and rejects option-injection aliases.
#[test]
fn ssh_alias_cache_bounds_eviction_parsing_and_safety_guards() {
    assert_eq!(SSH_CONFIG_RESOLVE_TIMEOUT_MS, 1_000);
    assert_eq!(SSH_HOST_ALIAS_CACHE_MAX_ENTRIES, 64);

    assert!(!is_safe_ssh_host_alias(""));
    assert!(!is_safe_ssh_host_alias("-oProxyCommand=evil"));
    assert!(!is_safe_ssh_host_alias("bad host"));
    assert!(is_safe_ssh_host_alias("work-gh"));

    let sample_output = "user git\nhostname ssh.github.com\nport 443\n";
    let parsed = parse_ssh_g_hostname(sample_output).unwrap();
    assert_eq!(parsed, "ssh.github.com");
    assert_eq!(fold_canonical_ssh_hostname(&parsed), "github.com");

    // Verify cache hit avoids duplicate probe calls and evicts oldest past capacity.
    let probe_calls = AtomicUsize::new(0);
    let mut cache = SshHostAliasCache::new(SSH_HOST_ALIAS_CACHE_MAX_ENTRIES);
    let resolve_cached = |cache: &mut SshHostAliasCache, alias: &str, result: Option<&str>| {
        if let Some(hit) = cache.get(alias) {
            return hit;
        }
        probe_calls.fetch_add(1, Ordering::Relaxed);
        let resolved = result.map(str::to_string);
        cache.put(alias, resolved.clone());
        resolved
    };

    for idx in 0..SSH_HOST_ALIAS_CACHE_MAX_ENTRIES {
        let alias = format!("alias-{idx}");
        let resolved = resolve_cached(&mut cache, &alias, Some("github.com"));
        assert_eq!(resolved.as_deref(), Some("github.com"));
    }
    assert_eq!(
        probe_calls.load(Ordering::Relaxed),
        SSH_HOST_ALIAS_CACHE_MAX_ENTRIES
    );

    // Repeat lookup for `alias-1` hits cache (no extra probe call) and refreshes recency.
    let cached = resolve_cached(&mut cache, "ALIAS-1", Some("unexpected"));
    assert_eq!(cached.as_deref(), Some("github.com"));
    assert_eq!(
        probe_calls.load(Ordering::Relaxed),
        SSH_HOST_ALIAS_CACHE_MAX_ENTRIES
    );

    // Inserting the 65th entry evicts the least recently used (`alias-0`).
    let overflow = resolve_cached(&mut cache, "alias-overflow", None);
    assert!(overflow.is_none());
    assert!(cache.get("alias-0").is_none());
    assert_eq!(cache.get("alias-1"), Some(Some("github.com".to_string())));
    assert_eq!(cache.get("alias-overflow"), Some(None));
}

/// Verifies `run_ssh_g_probe` terminates hanging child processes within its short timeout
/// and resolves real `~/.ssh/config` aliases via `ssh -F <temp> -G` when `ssh` is installed.
#[test]
fn ssh_g_probe_enforces_short_timeout_and_resolves_ssh_config_file() {
    let (shell, sleep_args): (PathBuf, Vec<&str>) = if cfg!(windows) {
        (
            PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            vec!["/C", "ping -n 6 127.0.0.1 >NUL"],
        )
    } else {
        (PathBuf::from("/bin/sh"), vec!["-c", "sleep 5"])
    };

    let started = Instant::now();
    let timed_out = run_ssh_g_probe(&shell, &sleep_args, Duration::from_millis(150));
    assert!(timed_out.is_none());
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "slow ssh probe must abort promptly after timeout"
    );

    let binary_name = if cfg!(windows) { "ssh.exe" } else { "ssh" };
    if let Some(ssh_bin) = find_executable_in_path(binary_name) {
        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("ssh_config");
        std::fs::write(
            &cfg_path,
            "Host work-gh\n  HostName github.com\n  User git\n",
        )
        .unwrap();
        let cfg_str = cfg_path.to_string_lossy().into_owned();
        let resolved = run_ssh_g_probe(
            &ssh_bin,
            &["-F", &cfg_str, "-G", "--", "work-gh"],
            Duration::from_millis(SSH_CONFIG_RESOLVE_TIMEOUT_MS),
        );
        assert_eq!(resolved.as_deref(), Some("github.com"));
    }
}
