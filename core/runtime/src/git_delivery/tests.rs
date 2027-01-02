//! Unit tests for `git_delivery`: per-segment `/` Compare URL encoding,
//! async managed `ssh -G` host alias resolution, timeout non-poisoning, and LRU eviction.

use std::{
    path::PathBuf,
    sync::{
        Mutex as StdMutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use pamu_platform::process::find_executable_in_path;

use super::{
    ParsedRemoteRepository, PullRequestForgeKind, SSH_CONFIG_RESOLVE_TIMEOUT_MS,
    SSH_HOST_ALIAS_CACHE_MAX_ENTRIES, build_compare_url, build_compare_url_for_head,
    parse_remote_repository, parse_remote_repository_async,
    ssh_alias::{
        SshAliasProbeOutcome, SshHostAliasCache, fold_canonical_ssh_hostname,
        is_safe_ssh_host_alias, parse_ssh_g_hostname, resolve_ssh_alias_with_probe,
        run_ssh_g_probe,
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

/// Verifies `SshHostAliasCache` caches definitive hits & unaliased misses, never caches transient
/// failures/timeouts, enforces bounded 64-entry LRU eviction, and rejects option-injection aliases.
#[tokio::test]
async fn ssh_alias_cache_bounds_eviction_and_does_not_poison_on_transient_failure() {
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

    // Transient failure / timeout must NOT poison the cache: a subsequent probe succeeds and caches.
    let cache = StdMutex::new(SshHostAliasCache::new(SSH_HOST_ALIAS_CACHE_MAX_ENTRIES));
    let probe_calls = AtomicUsize::new(0);
    let first = resolve_ssh_alias_with_probe(&cache, "flaky-gh", |_| async {
        probe_calls.fetch_add(1, Ordering::Relaxed);
        SshAliasProbeOutcome::TransientFailure
    })
    .await;
    assert_eq!(first, None);
    assert_eq!(probe_calls.load(Ordering::Relaxed), 1);

    let second = resolve_ssh_alias_with_probe(&cache, "flaky-gh", |_| async {
        probe_calls.fetch_add(1, Ordering::Relaxed);
        SshAliasProbeOutcome::Resolved("github.com".to_string())
    })
    .await;
    assert_eq!(second.as_deref(), Some("github.com"));
    assert_eq!(probe_calls.load(Ordering::Relaxed), 2);

    // Subsequent lookup hits cache without invoking probe again.
    let third = resolve_ssh_alias_with_probe(&cache, "FLAKY-GH", |_| async {
        probe_calls.fetch_add(1, Ordering::Relaxed);
        SshAliasProbeOutcome::TransientFailure
    })
    .await;
    assert_eq!(third.as_deref(), Some("github.com"));
    assert_eq!(probe_calls.load(Ordering::Relaxed), 2);

    // Definitive unaliased host IS cached so repeated polls do not respawn `ssh -G`.
    let unaliased_first = resolve_ssh_alias_with_probe(&cache, "ghe.corp.internal", |_| async {
        probe_calls.fetch_add(1, Ordering::Relaxed);
        SshAliasProbeOutcome::Unaliased
    })
    .await;
    assert_eq!(unaliased_first, None);
    assert_eq!(probe_calls.load(Ordering::Relaxed), 3);

    let unaliased_second = resolve_ssh_alias_with_probe(&cache, "ghe.corp.internal", |_| async {
        probe_calls.fetch_add(1, Ordering::Relaxed);
        SshAliasProbeOutcome::Resolved("unexpected.example".to_string())
    })
    .await;
    assert_eq!(unaliased_second, None);
    assert_eq!(probe_calls.load(Ordering::Relaxed), 3);

    // Verify bounded LRU eviction at capacity 64.
    let bounded = StdMutex::new(SshHostAliasCache::new(SSH_HOST_ALIAS_CACHE_MAX_ENTRIES));
    for idx in 0..SSH_HOST_ALIAS_CACHE_MAX_ENTRIES {
        let alias = format!("alias-{idx}");
        let resolved = resolve_ssh_alias_with_probe(&bounded, &alias, |_| async {
            SshAliasProbeOutcome::Resolved("github.com".to_string())
        })
        .await;
        assert_eq!(resolved.as_deref(), Some("github.com"));
    }
    // Refresh `alias-1` recency, then insert a 65th entry to evict `alias-0`.
    assert_eq!(
        bounded.lock().expect("lock").get("alias-1"),
        Some(Some("github.com".to_string()))
    );
    let _ = resolve_ssh_alias_with_probe(&bounded, "alias-overflow", |_| async {
        SshAliasProbeOutcome::Unaliased
    })
    .await;
    assert!(bounded.lock().expect("lock").get("alias-0").is_none());
    assert_eq!(
        bounded.lock().expect("lock").get("alias-1"),
        Some(Some("github.com".to_string()))
    );
    assert_eq!(
        bounded.lock().expect("lock").get("alias-overflow"),
        Some(None)
    );
}

/// Verifies async `run_ssh_g_probe` terminates hanging child process trees within its timeout,
/// returns `TransientFailure` on timeout, resolves `~/.ssh/config` via `ssh -F <temp> -G`,
/// and keeps `parse_remote_repository` pure while `parse_remote_repository_async` works cleanly.
#[tokio::test]
async fn ssh_g_probe_enforces_short_timeout_and_resolves_ssh_config_async() {
    let (shell, sleep_args): (PathBuf, Vec<&str>) = if cfg!(windows) {
        (
            PathBuf::from(r"C:\Windows\System32\cmd.exe"),
            vec!["/C", "ping -n 6 127.0.0.1 >NUL"],
        )
    } else {
        (PathBuf::from("/bin/sh"), vec!["-c", "sleep 5"])
    };

    let started = Instant::now();
    let timed_out = run_ssh_g_probe(&shell, &sleep_args, Duration::from_millis(150)).await;
    assert_eq!(timed_out, SshAliasProbeOutcome::TransientFailure);
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "slow ssh probe must abort promptly after timeout"
    );

    // Pure sync parser never blocks and still handles known hosts & `ssh.github.com` / `github.com-*`.
    let pure_gh = parse_remote_repository("git@ssh.github.com:Buktal/pamu.git").unwrap();
    assert_eq!(pure_gh.host, "github.com");
    assert_eq!(pure_gh.forge_kind, PullRequestForgeKind::GitHub);
    let async_gh = parse_remote_repository_async("https://github.com/Buktal/pamu.git")
        .await
        .unwrap();
    assert_eq!(async_gh.host, "github.com");
    assert_eq!(async_gh.forge_kind, PullRequestForgeKind::GitHub);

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
        )
        .await;
        assert_eq!(
            resolved,
            SshAliasProbeOutcome::Resolved("github.com".to_string())
        );
    }
}
