//! Turn skill reference normalization and off-lock allowlisted `SKILL.md` verification.

use std::{collections::BTreeSet, sync::Arc};

use pamu_provider_api::{ResolvedProviderLaunch, SkillReference};

use crate::{
    RuntimeError,
    extensions::{
        DisabledUserSkillsProvider, SkillEntry, SkillScope, apply_disabled_workspace_skills,
        discover_skills_with_roots, resolve_verified_skill_path_with_roots,
    },
    model::Thread,
    runtime::commands::extensions::provider_config_roots_for_launch,
    storage::StoreHandle,
};

pub(crate) use crate::support::normalize_and_strip_turn_skills;

/// Returns whether a discovered skill entry is invocable and enabled in workspace/global scopes.
pub(in crate::runtime) fn is_discovered_skill_enabled(
    entry: &SkillEntry,
    disabled_user_skills: &BTreeSet<String>,
) -> bool {
    let user_disabled = entry.scope == SkillScope::UserGlobal
        && disabled_user_skills.contains(&entry.name.to_ascii_lowercase());
    entry.user_invocable && !entry.disabled_in_workspace && !user_disabled
}

/// Returns whether a discovered skill entry matches `skill` for `active_provider`.
fn skill_entry_matches(entry: &SkillEntry, skill: &SkillReference, active_provider: &str) -> bool {
    let provider_ok =
        entry.recognized_by.is_empty() || entry.recognized_by.iter().any(|p| p == active_provider);
    if !provider_ok {
        return false;
    }
    if entry.name.eq_ignore_ascii_case(&skill.name) {
        return true;
    }
    skill.path.as_deref().is_some_and(|raw| {
        let normalized = raw.trim().replace('\\', "/");
        entry
            .relative_path
            .as_deref()
            .is_some_and(|p| p.replace('\\', "/") == normalized)
            || entry
                .display_path
                .as_deref()
                .is_some_and(|p| p.replace('\\', "/") == normalized)
    })
}

/// Resolves and verifies turn skill paths off-lock while dropping disallowed or disabled entries.
pub(in crate::runtime) async fn resolve_turn_skills_off_lock(
    store: &StoreHandle,
    disabled_user_skills_provider: &Arc<dyn DisabledUserSkillsProvider>,
    is_local_binding: bool,
    record: &Thread,
    runtime_launch: &ResolvedProviderLaunch,
    adapter: Option<&dyn pamu_provider_api::ProviderAdapter>,
    skills: &mut Vec<SkillReference>,
) -> Result<(), RuntimeError> {
    if skills.is_empty() || !is_local_binding {
        return Ok(());
    }
    let exec_root = record.execution_root().to_path_buf();
    let workspace_id = record.workspace_id;
    let overrides = match workspace_id {
        Some(ws_id) => {
            store
                .read(move |s| s.list_workspace_extension_overrides(ws_id))
                .await?
        }
        None => Vec::new(),
    };
    let disabled_user_skills: BTreeSet<String> = disabled_user_skills_provider
        .disabled_user_skills()
        .into_iter()
        .map(|name| name.trim().to_ascii_lowercase())
        .filter(|name| !name.is_empty())
        .collect();
    let provider_owned = runtime_launch.spec.provider.clone();
    let config_roots = provider_config_roots_for_launch(runtime_launch, adapter);
    let requested = std::mem::take(skills);
    let resolved = tokio::task::spawn_blocking(move || {
        let mut discovered = discover_skills_with_roots(
            workspace_id,
            Some(&exec_root),
            &config_roots,
            &[],
            Some(&provider_owned),
        );
        apply_disabled_workspace_skills(&mut discovered.skills, &overrides);
        let mut kept = Vec::with_capacity(requested.len());
        for mut skill in requested {
            if let Some(entry) = discovered
                .skills
                .iter()
                .find(|entry| skill_entry_matches(entry, &skill, &provider_owned))
            {
                if !is_discovered_skill_enabled(entry, &disabled_user_skills) {
                    continue;
                }
                skill.user_invocation_only = entry.user_invocation_only;
                if skill.path.is_none() {
                    skill.path = entry
                        .relative_path
                        .clone()
                        .or_else(|| entry.display_path.clone());
                }
            }
            skill.resolved_path = skill.path.as_deref().and_then(|raw_path| {
                resolve_verified_skill_path_with_roots(
                    Some(&exec_root),
                    &config_roots,
                    raw_path,
                    Some(&provider_owned),
                )
                .map(|path| path.to_string_lossy().into_owned())
            });
            kept.push(skill);
        }
        kept
    })
    .await
    .map_err(|err| {
        RuntimeError::Storage(crate::error::StorageError::Io(std::io::Error::other(
            format!("skill path resolution task failed: {err}"),
        )))
    })?;
    *skills = resolved;
    Ok(())
}
