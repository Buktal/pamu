/**
 * Shared `$` / `/` skill-mention ranking, compatibility filtering, deduplication, and token
 * formatting helpers. Pure, host-independent helpers without business-feature or i18n imports.
 * Mirrors Rust precedence, compatibility, and turn-cap rules from:
 * - `core/runtime/src/extensions/skills/discovery.rs`
 * - `core/provider-api/src/turn.rs`
 */
import {
  MAX_TURN_SKILLS,
  type SkillEntry,
  type SkillReference,
  type SkillScope,
} from "@pamu/contracts";

const SKILL_SCOPE_PRECEDENCE: Readonly<Record<SkillScope, number>> = {
  workspace: 3,
  user_global: 2,
  provider_native: 1,
};

export interface FilterEnabledSkillsOptions {
  activeProvider?: string | null;
  includeNonUserInvocable?: boolean;
}

// Checks whether a skill is recognized by the requested provider (empty `recognizedBy` allows all).
export function isSkillCompatibleWithProvider(
  skill: Pick<SkillEntry, "recognizedBy">,
  activeProvider: string | null | undefined,
): boolean {
  const provider = activeProvider?.trim();
  if (!provider) return true;
  if (skill.recognizedBy.length === 0) return true;
  return skill.recognizedBy.includes(provider);
}

// Toggles a user-global skill name in the sorted deduplicated disabled-skills list.
export function toggleDisabledUserSkillList(
  current: readonly string[],
  skillName: string,
): string[] {
  const normalized = skillName.trim();
  if (!normalized) return [...current];
  const next = new Set(current);
  if (next.has(normalized)) {
    next.delete(normalized);
  } else {
    next.add(normalized);
  }
  return Array.from(next).sort();
}

// Excludes disabled, non-user-invocable, and provider-incompatible skills from active composer suggestions.
export function filterEnabledSkills(
  skills: readonly SkillEntry[],
  disabledUserSkills: readonly string[],
  options?: FilterEnabledSkillsOptions,
): SkillEntry[] {
  const disabledSet =
    disabledUserSkills.length > 0 ? new Set(disabledUserSkills) : null;
  const includeNonUserInvocable = options?.includeNonUserInvocable === true;
  const activeProvider = options?.activeProvider;
  return skills.filter((skill) => {
    if (skill.disabledInWorkspace) return false;
    if (
      disabledSet &&
      skill.scope === "user_global" &&
      disabledSet.has(skill.name)
    ) {
      return false;
    }
    if (!includeNonUserInvocable && skill.userInvocable === false) {
      return false;
    }
    return isSkillCompatibleWithProvider(skill, activeProvider);
  });
}

// Deduplicates skills case-insensitively inside the active provider set by scope precedence.
function deduplicateByScopePrecedence(
  skills: readonly SkillEntry[],
): SkillEntry[] {
  const bestByName = new Map<string, SkillEntry>();
  for (const skill of skills) {
    const key = skill.name.trim().toLowerCase();
    if (!key) continue;
    const existing = bestByName.get(key);
    if (
      !existing ||
      SKILL_SCOPE_PRECEDENCE[skill.scope] >
        SKILL_SCOPE_PRECEDENCE[existing.scope]
    ) {
      bestByName.set(key, skill);
    }
  }
  return Array.from(bestByName.values());
}

// Ranks effective skills for composer `/` and `$` popovers by prefix then substring match.
export function rankComposerSkills(
  skills: readonly SkillEntry[],
  rawQuery: string,
  activeProvider?: string | null,
): SkillEntry[] {
  const compatible = activeProvider
    ? skills.filter((skill) =>
        isSkillCompatibleWithProvider(skill, activeProvider),
      )
    : skills;
  const effective = deduplicateByScopePrecedence(compatible);
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return effective;
  }
  const scored: Array<{ skill: SkillEntry; rank: number }> = [];
  for (const skill of effective) {
    const nameLower = skill.name.toLowerCase();
    const descLower = skill.description.toLowerCase();
    if (nameLower === query) {
      scored.push({ skill, rank: 0 });
    } else if (nameLower.startsWith(query)) {
      scored.push({ skill, rank: 1 });
    } else if (nameLower.includes(query)) {
      scored.push({ skill, rank: 2 });
    } else if (descLower.includes(query)) {
      scored.push({ skill, rank: 3 });
    }
  }
  scored.sort(
    (a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name),
  );
  return scored.map((entry) => entry.skill);
}

// Converts a discovered `SkillEntry` into the compact `SkillReference` sent on `TurnInput.skills`.
export function toSkillReference(skill: SkillEntry): SkillReference {
  return {
    name: skill.name.trim(),
    path: skill.relativePath ?? skill.displayPath ?? null,
    userInvocationOnly: skill.userInvocationOnly,
  };
}

// Deduplicates structured skill references case-insensitively by name, capped to `MAX_TURN_SKILLS`.
export function deduplicateSkillReferences(
  skills: readonly SkillReference[],
): SkillReference[] {
  const seen = new Set<string>();
  const out: SkillReference[] = [];
  for (const skill of skills) {
    const name = skill.name.trim().replace(/^\$+/, "");
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name,
      path: skill.path?.trim() || null,
      userInvocationOnly: Boolean(skill.userInvocationOnly),
    });
    if (out.length >= MAX_TURN_SKILLS) {
      break;
    }
  }
  return out;
}

// Checks whether a draft skill pill remains compatible with the currently selected provider.
export function reconcileDraftSkillCompatibility(
  skillName: string,
  skillsSnapshot: readonly SkillEntry[] | undefined,
  disabledUserSkills: readonly string[],
  activeProvider: string | null | undefined,
): { compatible: boolean; entry: SkillEntry | null } {
  if (skillsSnapshot === undefined || !activeProvider?.trim()) {
    return { compatible: true, entry: null };
  }
  const key = skillName.trim().toLowerCase();
  const enabled = filterEnabledSkills(skillsSnapshot, disabledUserSkills, {
    activeProvider,
  });
  const matching = deduplicateByScopePrecedence(enabled).find(
    (skill) => skill.name.toLowerCase() === key,
  );
  if (matching) {
    return { compatible: true, entry: matching };
  }
  return { compatible: false, entry: null };
}

// Formats a selected skill name as the plain prompt token inserted by the `$` composer popover.
export function formatInsertedSkillToken(skillName: string): string {
  return `$${skillName.trim()}`;
}
