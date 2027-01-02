//! Unit tests for workspace skill symlink/junction boundary enforcement, ADR 0003 higher-version
//! manifest write rejection, and bounded non-following `SKILL.md` sync validation.

use std::{fs, path::Path};

use crate::{
    ExtensionsError,
    extensions::{ProviderConfigRoots, SkillManageScope},
};

use super::{
    HostPlatform, import_local_skill_for_platform,
    manifest::{
        MANAGED_SKILLS_MANIFEST_VERSION, load_managed_skills_manifest,
        load_managed_skills_manifest_for_write,
    },
    sync_canonical_skill_for_platform, uninstall_canonical_skill_for_platform,
};

/// Creates a real OS directory symlink (Unix) or NTFS junction (Windows) without requiring elevation.
fn create_dir_link(target: &Path, link: &Path) {
    if let Some(parent) = link.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    #[cfg(unix)]
    std::os::unix::fs::symlink(target, link).unwrap();
    #[cfg(windows)]
    pamu_platform::process::create_windows_junction(link, target).unwrap();
}

/// Writes a minimal valid local skill directory under `dir`.
fn write_sample_skill(dir: &Path, name: &str, body: &str) {
    fs::create_dir_all(dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Sample skill\n---\n{body}\n"),
    )
    .unwrap();
}

/// Verifies symlinked/junctioned `.agents/skills` pointing outside the workspace is rejected
/// across import, sync, and uninstall without modifying or deleting the external directory.
#[test]
fn workspace_symlinked_agents_skills_escaping_root_is_rejected_without_touching_outside() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let home = tmp.path().join("home");
    let outside = tmp.path().join("outside-agents");
    let manifest = tmp.path().join("managed-skills.json");
    fs::create_dir_all(&ws).unwrap();
    fs::create_dir_all(&home).unwrap();
    write_sample_skill(
        &outside.join("escape-skill"),
        "escape-skill",
        "OUTSIDE_KEEP",
    );
    fs::write(outside.join("sentinel.txt"), "DO_NOT_TOUCH").unwrap();

    create_dir_link(&outside, &ws.join(".agents").join("skills"));

    let src = tmp.path().join("incoming");
    write_sample_skill(&src, "escape-skill", "INCOMING_OVERWRITE");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    let import_err = import_local_skill_for_platform(
        &src,
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(import_err, ExtensionsError::SkillUnsafePath(_)));

    let sync_err = sync_canonical_skill_for_platform(
        "escape-skill",
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(sync_err, ExtensionsError::SkillUnsafePath(_)));

    let uninstall_err = uninstall_canonical_skill_for_platform(
        "escape-skill",
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(uninstall_err, ExtensionsError::SkillUnsafePath(_)));

    // External directory and its files must remain completely untouched.
    assert_eq!(
        fs::read_to_string(outside.join("sentinel.txt")).unwrap(),
        "DO_NOT_TOUCH"
    );
    assert!(
        fs::read_to_string(outside.join("escape-skill").join("SKILL.md"))
            .unwrap()
            .contains("OUTSIDE_KEEP")
    );
    assert!(!manifest.exists());
}

/// Verifies symlinked/junctioned `.claude/skills` pointing outside the workspace is rejected
/// across import, sync, and uninstall without writing into or deleting from the external directory.
#[test]
fn workspace_symlinked_claude_skills_escaping_root_is_rejected_without_touching_outside() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let home = tmp.path().join("home");
    let outside_claude = tmp.path().join("outside-claude");
    let manifest = tmp.path().join("managed-skills.json");
    fs::create_dir_all(&ws).unwrap();
    fs::create_dir_all(&home).unwrap();
    write_sample_skill(
        &outside_claude.join("guarded-skill"),
        "guarded-skill",
        "OUTSIDE_CLAUDE_KEEP",
    );
    fs::write(outside_claude.join("sentinel.txt"), "CLAUDE_EXTERNAL").unwrap();

    create_dir_link(&outside_claude, &ws.join(".claude").join("skills"));

    let src = tmp.path().join("incoming");
    write_sample_skill(&src, "guarded-skill", "NEW_PAYLOAD");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    // Import must reject before creating `.agents/skills/guarded-skill` or touching `outside_claude`.
    let import_err = import_local_skill_for_platform(
        &src,
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(import_err, ExtensionsError::SkillUnsafePath(_)));
    assert!(!ws.join(".agents/skills/guarded-skill").exists());

    // Plant a real canonical workspace skill; both sync and uninstall must still reject escaping `.claude/skills`.
    write_sample_skill(
        &ws.join(".agents/skills/guarded-skill"),
        "guarded-skill",
        "CANONICAL_LOCAL",
    );

    let sync_err = sync_canonical_skill_for_platform(
        "guarded-skill",
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(sync_err, ExtensionsError::SkillUnsafePath(_)));

    let uninstall_err = uninstall_canonical_skill_for_platform(
        "guarded-skill",
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(uninstall_err, ExtensionsError::SkillUnsafePath(_)));

    // Neither the external directory nor the canonical workspace skill was mutated or deleted.
    assert_eq!(
        fs::read_to_string(outside_claude.join("sentinel.txt")).unwrap(),
        "CLAUDE_EXTERNAL"
    );
    assert!(
        fs::read_to_string(outside_claude.join("guarded-skill").join("SKILL.md"))
            .unwrap()
            .contains("OUTSIDE_CLAUDE_KEEP")
    );
    assert!(ws.join(".agents/skills/guarded-skill/SKILL.md").is_file());
}

/// Verifies ADR 0003 forward-version guard: read-only discovery tolerates a higher-version
/// `managed-skills.json`, while mutating skill operations reject it without overwriting disk.
#[test]
fn higher_version_managed_skills_manifest_is_rejected_on_write_without_overwriting() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let home = tmp.path().join("home");
    let manifest = tmp.path().join("managed-skills.json");
    fs::create_dir_all(&ws).unwrap();
    fs::create_dir_all(&home).unwrap();

    let future_version = MANAGED_SKILLS_MANIFEST_VERSION + 1;
    let future_raw = serde_json::json!({
        "version": future_version,
        "records": [{ "futureSchemaField": true }]
    })
    .to_string();
    fs::write(&manifest, &future_raw).unwrap();

    // Read-only loader tolerates future manifest cleanly without modifying disk.
    let readonly = load_managed_skills_manifest(&manifest);
    assert_eq!(readonly.version, MANAGED_SKILLS_MANIFEST_VERSION);
    assert!(readonly.records.is_empty());
    assert_eq!(fs::read_to_string(&manifest).unwrap(), future_raw);

    // Write loader rejects higher-version manifest strictly.
    assert!(load_managed_skills_manifest_for_write(&manifest).is_err());

    let src = tmp.path().join("incoming");
    write_sample_skill(&src, "future-guard", "BODY");
    let roots = ProviderConfigRoots::from_home(Some(&home));

    assert!(
        import_local_skill_for_platform(
            &src,
            SkillManageScope::Workspace,
            Some(&ws),
            &roots,
            &manifest,
            true,
            HostPlatform::current(),
        )
        .is_err()
    );
    assert!(!ws.join(".agents/skills/future-guard").exists());
    assert_eq!(fs::read_to_string(&manifest).unwrap(), future_raw);

    // Existing canonical skill cannot be synced or uninstalled against a higher-version manifest.
    write_sample_skill(
        &ws.join(".agents/skills/future-guard"),
        "future-guard",
        "BODY",
    );
    assert!(
        sync_canonical_skill_for_platform(
            "future-guard",
            SkillManageScope::Workspace,
            Some(&ws),
            &roots,
            &manifest,
            true,
            HostPlatform::current(),
        )
        .is_err()
    );
    assert!(
        uninstall_canonical_skill_for_platform(
            "future-guard",
            SkillManageScope::Workspace,
            Some(&ws),
            &roots,
            &manifest,
            true,
            HostPlatform::current(),
        )
        .is_err()
    );
    assert!(ws.join(".agents/skills/future-guard/SKILL.md").is_file());
    assert_eq!(fs::read_to_string(&manifest).unwrap(), future_raw);
}

/// Verifies `sync_canonical_skill_for_platform` rejects an oversized (> 64 KiB) `SKILL.md`
/// cleanly under the bounded validation reader.
#[test]
fn sync_canonical_skill_rejects_oversized_skill_md() {
    let tmp = tempfile::tempdir().unwrap();
    let ws = tmp.path().join("workspace");
    let home = tmp.path().join("home");
    let manifest = tmp.path().join("managed-skills.json");
    let ssot = ws.join(".agents/skills/huge-skill");
    fs::create_dir_all(&ssot).unwrap();
    fs::create_dir_all(&home).unwrap();
    let huge = format!(
        "---\nname: huge-skill\ndescription: Big\n---\n{}\n",
        "x".repeat(70 * 1024)
    );
    fs::write(ssot.join("SKILL.md"), huge).unwrap();

    let roots = ProviderConfigRoots::from_home(Some(&home));
    let err = sync_canonical_skill_for_platform(
        "huge-skill",
        SkillManageScope::Workspace,
        Some(&ws),
        &roots,
        &manifest,
        true,
        HostPlatform::current(),
    )
    .unwrap_err();
    assert!(matches!(err, ExtensionsError::SkillPackageInvalid(_)));
}
