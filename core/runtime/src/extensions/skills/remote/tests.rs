//! Unit tests for remote skill source parsing, traversal blocking, SSRF IP classification,
//! allowlisted redirect policies, and `skills.sh` JSON catalog parsing.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use url::Url;

use crate::ExtensionsError;

use super::{
    RedirectScope, RemoteSkillHost, SKILLS_REGISTRY_MAX_RESULTS, is_ssrf_blocked_ip,
    parse_remote_skill_source,
    registry::{parse_registry_search_response, resolve_registry_endpoint},
};

#[test]
fn parses_github_shorthand_urls_and_gitlab_nested_group_urls() {
    let short = parse_remote_skill_source("octocat/hello-skill", None, None, None).unwrap();
    assert_eq!(short.host, RemoteSkillHost::GitHub);
    assert_eq!(short.namespace, vec!["octocat"]);
    assert_eq!(short.repo, "hello-skill");
    assert_eq!(
        short.build_archive_url().unwrap().as_str(),
        "https://github.com/octocat/hello-skill/archive/HEAD.zip"
    );

    let gh_tree = parse_remote_skill_source(
        "https://github.com/acme/skills-pack/tree/v2.1/skills/tdd",
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(gh_tree.git_ref.as_deref(), Some("v2.1"));
    assert_eq!(
        gh_tree.subpath,
        Some(vec!["skills".to_string(), "tdd".to_string()])
    );
    assert_eq!(
        gh_tree.build_archive_url().unwrap().as_str(),
        "https://github.com/acme/skills-pack/archive/v2.1.zip"
    );

    let gh_blob = parse_remote_skill_source(
        "https://github.com/acme/skills-pack/blob/main/skills/lint/SKILL.md",
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(
        gh_blob.subpath,
        Some(vec!["skills".to_string(), "lint".to_string()])
    );

    let gl = parse_remote_skill_source(
        "https://gitlab.com/org/team/agent-skills/-/tree/release-1/skills/audit",
        None,
        None,
        None,
    )
    .unwrap();
    assert_eq!(gl.host, RemoteSkillHost::GitLab);
    assert_eq!(gl.namespace, vec!["org", "team"]);
    assert_eq!(gl.repo, "agent-skills");
    assert_eq!(gl.git_ref.as_deref(), Some("release-1"));
    assert_eq!(
        gl.build_archive_url().unwrap().as_str(),
        "https://gitlab.com/org/team/agent-skills/-/archive/release-1/agent-skills-release-1.zip"
    );

    let gl_slash_ref = parse_remote_skill_source(
        "https://gitlab.com/org/agent-skills.git",
        Some("release/2027"),
        Some("skills/audit/"),
        None,
    )
    .unwrap();
    assert_eq!(
        gl_slash_ref.build_archive_url().unwrap().as_str(),
        "https://gitlab.com/org/agent-skills/-/archive/release/2027/agent-skills-release-2027.zip"
    );
}

#[test]
fn rejects_traversal_control_chars_insecure_schemes_and_private_literal_ips() {
    for bad_source in [
        "",
        "../secret/repo",
        "owner/../repo",
        "owner/repo/extra",
        "http://github.com/owner/repo",
        "https://user:pass@github.com/owner/repo",
        "https://github.com:8443/owner/repo",
        "https://evil.example.com/owner/repo",
        "https://github.com/owner/repo?foo=bar",
        "https://github.com/owner/repo/tree/main/%2e%2e/escape",
        "owner/repo\nX-Header: bad",
    ] {
        assert!(
            matches!(
                parse_remote_skill_source(bad_source, None, None, None),
                Err(ExtensionsError::SkillRemoteSourceInvalid(_))
            ),
            "expected SkillRemoteSourceInvalid for {bad_source:?}"
        );
    }

    for bad_ref in [
        "../main",
        "main/../../escape",
        "refs..heads",
        "-flag",
        "branch.lock",
        "main@{0}",
        "main%2e%2e",
        "main\0null",
    ] {
        assert!(
            matches!(
                parse_remote_skill_source("owner/repo", Some(bad_ref), None, None),
                Err(ExtensionsError::SkillRemoteSourceInvalid(_))
            ),
            "expected SkillRemoteSourceInvalid for ref {bad_ref:?}"
        );
    }

    for bad_subpath in [
        "../outside",
        "skills/../../outside",
        "/etc/passwd",
        "C:\\Windows\\System32",
        "skills\\nested",
        "skills/%2e%2e/bad",
        "a/b/c/d/e/f/g/h/i",
    ] {
        assert!(
            matches!(
                parse_remote_skill_source("owner/repo", None, Some(bad_subpath), None),
                Err(ExtensionsError::SkillRemoteSourceInvalid(_))
            ),
            "expected SkillRemoteSourceInvalid for subpath {bad_subpath:?}"
        );
    }

    for ssrf_url in [
        "https://127.0.0.1/owner/repo",
        "https://169.254.169.254/owner/repo",
        "https://10.0.0.1/owner/repo",
        "https://[::1]/owner/repo",
    ] {
        assert!(
            matches!(
                parse_remote_skill_source(ssrf_url, None, None, None),
                Err(ExtensionsError::SkillRemoteTargetBlocked(_))
            ),
            "expected SkillRemoteTargetBlocked for {ssrf_url:?}"
        );
    }
}

#[test]
fn ssrf_ip_blocklist_covers_private_loopback_link_local_imds_and_ipv6_transitions() {
    let blocked: &[IpAddr] = &[
        IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0)),
        IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)),
        IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(168, 63, 129, 16)),
        IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
        IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
        IpAddr::V4(Ipv4Addr::new(224, 0, 0, 1)),
        IpAddr::V4(Ipv4Addr::new(255, 255, 255, 255)),
        IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        IpAddr::V6(Ipv6Addr::LOCALHOST),
        IpAddr::V6(Ipv6Addr::new(0xfe80, 0, 0, 0, 0, 0, 0, 1)),
        IpAddr::V6(Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254)),
        IpAddr::V6(Ipv6Addr::new(0, 0, 0, 0, 0, 0xffff, 0x7f00, 0x0001)),
        IpAddr::V6(Ipv6Addr::new(0x0064, 0xff9b, 0, 0, 0, 0, 0xa9fe, 0xa9fe)),
        IpAddr::V6(Ipv6Addr::new(0x2002, 0x0a00, 0x0001, 0, 0, 0, 0, 1)),
    ];
    for ip in blocked {
        assert!(is_ssrf_blocked_ip(*ip), "expected blocked IP: {ip}");
    }

    let allowed: &[IpAddr] = &[
        IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4)),
        IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1)),
        IpAddr::V6(Ipv6Addr::new(0x2606, 0x4700, 0x4700, 0, 0, 0, 0, 0x1111)),
    ];
    for ip in allowed {
        assert!(!is_ssrf_blocked_ip(*ip), "expected allowed public IP: {ip}");
    }
}

#[test]
fn redirect_allowlist_permits_github_archive_hosts_and_blocks_others_or_downgrades() {
    let gh = RedirectScope::GitHubArchive;
    assert!(
        gh.allows_url(&Url::parse("https://codeload.github.com/a/b/zip/main").unwrap())
            .is_ok()
    );
    assert!(
        gh.allows_url(&Url::parse("https://objects.githubusercontent.com/archive.zip").unwrap())
            .is_ok()
    );
    assert!(
        gh.allows_url(&Url::parse("http://codeload.github.com/a/b/zip/main").unwrap())
            .is_err()
    );
    assert!(
        gh.allows_url(&Url::parse("https://evil.example.com/a/b.zip").unwrap())
            .is_err()
    );

    let gl = RedirectScope::GitLabArchive;
    assert!(
        gl.allows_url(&Url::parse("https://gitlab.com/a/b/-/archive/main/b-main.zip").unwrap())
            .is_ok()
    );
    assert!(
        gl.allows_url(&Url::parse("https://codeload.github.com/a/b/zip/main").unwrap())
            .is_err()
    );
}

#[test]
fn registry_parser_enforces_50_item_cap_and_endpoint_blocks_ssrf_overrides() {
    let mut entries = Vec::new();
    for idx in 0..65 {
        entries.push(serde_json::json!({
            "id": format!("acme/skills/skill-{idx}"),
            "skillId": format!("skill-{idx}"),
            "name": format!("Skill {idx}"),
            "description": "Helpful skill",
            "source": "acme/skills",
            "installs": idx
        }));
    }
    // Include one malformed entry with invalid host to verify per-entry fault isolation.
    entries.push(serde_json::json!({
        "id": "bad/entry",
        "skillId": "bad",
        "source": "http://169.254.169.254/evil/repo"
    }));
    let bytes = serde_json::to_vec(&serde_json::json!({ "skills": entries })).unwrap();
    let parsed = parse_registry_search_response("test", &bytes, 100).unwrap();
    assert_eq!(parsed.items.len(), SKILLS_REGISTRY_MAX_RESULTS);
    assert!(parsed.truncated);

    assert!(resolve_registry_endpoint(Some("http://169.254.169.254/api"), "tdd", 20).is_err());
    assert!(resolve_registry_endpoint(Some("https://10.0.0.5/api"), "tdd", 20).is_err());
    assert!(resolve_registry_endpoint(Some("http://example.com/api"), "tdd", 20).is_err());
    let local = resolve_registry_endpoint(Some("http://127.0.0.1:4123"), "tdd", 20).unwrap();
    assert_eq!(
        local.url.as_str(),
        "http://127.0.0.1:4123/api/search?q=tdd&limit=20"
    );
}

#[tokio::test]
async fn pinned_dns_resolver_pins_target_host_and_resolves_proxy_host_via_lookup_host() {
    use std::net::SocketAddr;

    use super::http::PinnedDnsResolver;

    let pinned_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(140, 82, 121, 4)), 443);
    let resolver = PinnedDnsResolver::new("github.com", vec![pinned_addr]);

    for matched_host in ["github.com", "GITHUB.COM", "github.com."] {
        let resolved: Vec<SocketAddr> = resolver
            .resolve_host_name(matched_host)
            .await
            .expect("pinned target host must resolve")
            .collect();
        assert_eq!(resolved, vec![pinned_addr]);
    }

    let proxy_addrs: Vec<SocketAddr> = resolver
        .resolve_host_name("localhost")
        .await
        .expect("distinct proxy hostname must resolve normally via lookup_host")
        .collect();
    assert!(!proxy_addrs.is_empty());
    assert!(
        proxy_addrs.iter().all(|addr| addr.ip().is_loopback()),
        "proxy host localhost must resolve to loopback instead of pinned target IP: {proxy_addrs:?}"
    );
    assert!(!proxy_addrs.contains(&pinned_addr));
}
