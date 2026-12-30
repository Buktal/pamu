/**
 * Pure desktop settings model and optimistic patch helpers.
 * Mirrors `core/provider-api` default built-in provider instances and
 * `apps/desktop/src-tauri/src/commands/shell/settings_ops.rs` settings patching rules without touching any desktop host transport.
 */

import {
  AUTO_ARCHIVE_ALLOWED_DAYS,
  CURRENT_SETTINGS_VERSION,
  DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  DEFAULT_UI_ZOOM_PERCENT,
  type DesktopSettings,
  type DesktopSettingsPatch,
  MAX_PREVIOUS_WORKTREE_DIRS,
  MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { uniq } from "es-toolkit";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import {
  BUILTIN_PROVIDER_IDS,
  createDefaultProviderConfig,
  DEFAULT_PROVIDER_ACCENT_COLOR,
  PROVIDER_DISPLAY_NAMES,
} from "@/lib/providerDescriptors";

/** Supported fixed auto-archive retention durations (in days). */
export type AutoArchiveRetentionDays =
  (typeof AUTO_ARCHIVE_ALLOWED_DAYS)[number];

// Checks whether a value is one of the supported fixed auto-archive retention presets.
export function isAutoArchiveRetentionDays(
  value: number,
): value is AutoArchiveRetentionDays {
  return (AUTO_ARCHIVE_ALLOWED_DAYS as readonly number[]).includes(value);
}

// Maps any legacy or out-of-range retention duration to the nearest supported preset (breaking ties upward).
export function normalizeAutoArchiveRetentionDays(
  value: number,
): AutoArchiveRetentionDays {
  if (!Number.isFinite(value)) {
    return DEFAULT_AUTO_ARCHIVE_AFTER_DAYS;
  }
  if (isAutoArchiveRetentionDays(value)) {
    return value;
  }
  let nearest: AutoArchiveRetentionDays = AUTO_ARCHIVE_ALLOWED_DAYS[0];
  let minDistance = Math.abs(value - nearest);
  for (const preset of AUTO_ARCHIVE_ALLOWED_DAYS) {
    const distance = Math.abs(value - preset);
    if (
      distance < minDistance ||
      (distance === minDistance && preset > nearest)
    ) {
      nearest = preset;
      minDistance = distance;
    }
  }
  return nearest;
}

// Builds the 5 default built-in provider instances from `providerDescriptors.ts` mirroring core/provider-api::default_builtin_instances.
export function createDefaultBuiltinInstances(): Record<
  string,
  ProviderInstanceConfig
> {
  const instances: Record<string, ProviderInstanceConfig> = {};
  for (const id of BUILTIN_PROVIDER_IDS) {
    instances[id] = {
      id,
      providerKind: id,
      displayName: PROVIDER_DISPLAY_NAMES[id],
      accentColor: DEFAULT_PROVIDER_ACCENT_COLOR[id],
      enabled: true,
      builtinDefault: true,
      environment: [],
      config: createDefaultProviderConfig(id),
      lastPermissionMode: null,
      lastModelId: null,
      lastReasoningEffort: null,
      hiddenModels: [],
      favoriteModels: [],
    };
  }
  return instances;
}

export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = {
  version: CURRENT_SETTINGS_VERSION,
  theme: "system",
  language: "system",
  window: null,
  providerInstances: createDefaultBuiltinInstances(),
  defaultProviderInstanceId: null,
  onboardingDismissed: false,
  terminalShell: null,
  autoCheckUpdates: true,
  autoDownloadUpdates: false,
  autoArchiveEnabled: false,
  autoArchiveAfterDays: DEFAULT_AUTO_ARCHIVE_AFTER_DAYS,
  worktreesDirectory: null,
  previousWorktreesDirectories: [],
  externalMcpServers: {},
  closeToTray: false,
  uiZoomPercent: DEFAULT_UI_ZOOM_PERCENT,
  uiFontSize: DEFAULT_UI_FONT_SIZE,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  preferredExternalEditor: null,
  outboundProxy: {
    mode: "system",
    customUrl: null,
    noProxy: null,
    username: null,
    passwordSecretRef: null,
  },
  disabledUserSkills: [],
  workspaceReasoningEfforts: {},
};

// Trims whitespace and one outer pair of matching quotes from a user-entered path.
export function normalizePathInput(raw: string): string | null {
  const trimmed = raw.trim();
  const unquoted =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
      ? trimmed.slice(1, -1).trim()
      : trimmed;
  return unquoted.length > 0 ? unquoted : null;
}

// Applies a worktreesDirectory patch while maintaining bounded deduplicated history of prior directories.
function patchWorktreesDirectory(
  currentDir: string | null,
  currentHistory: readonly string[],
  patchedDir: string | null | undefined,
): {
  worktreesDirectory: string | null;
  previousWorktreesDirectories: string[];
} {
  let previousWorktreesDirectories = [...currentHistory];
  if (patchedDir === undefined) {
    return { worktreesDirectory: currentDir, previousWorktreesDirectories };
  }
  const nextDir = patchedDir !== null ? normalizePathInput(patchedDir) : null;
  const changed =
    currentDir !== null && nextDir !== null
      ? normalizeExecutionRootPathKey(currentDir) !==
        normalizeExecutionRootPathKey(nextDir)
      : currentDir !== nextDir;
  if (changed && currentDir !== null) {
    const prevKey = normalizeExecutionRootPathKey(currentDir);
    previousWorktreesDirectories = previousWorktreesDirectories.filter(
      (entry) => normalizeExecutionRootPathKey(entry) !== prevKey,
    );
    previousWorktreesDirectories.push(currentDir);
  }
  if (nextDir !== null) {
    const nextKey = normalizeExecutionRootPathKey(nextDir);
    previousWorktreesDirectories = previousWorktreesDirectories.filter(
      (entry) => normalizeExecutionRootPathKey(entry) !== nextKey,
    );
  }
  if (previousWorktreesDirectories.length > MAX_PREVIOUS_WORKTREE_DIRS) {
    previousWorktreesDirectories = previousWorktreesDirectories.slice(
      previousWorktreesDirectories.length - MAX_PREVIOUS_WORKTREE_DIRS,
    );
  }
  return { worktreesDirectory: nextDir, previousWorktreesDirectories };
}

// Updates one workspace-scoped reasoning effort override while enforcing bounded LRU capacity.
function patchWorkspaceReasoningEfforts(
  current: DesktopSettings["workspaceReasoningEfforts"],
  patch: DesktopSettingsPatch["workspaceReasoningEffort"],
): DesktopSettings["workspaceReasoningEfforts"] {
  if (!patch) return current;
  const nextMap = { ...current };
  const key = patch.scopeKey.trim();
  const effort = patch.reasoningEffort?.trim() || "";
  if (!key) return nextMap;
  if (!effort) {
    delete nextMap[key];
    return nextMap;
  }
  nextMap[key] = effort;
  const keys = Object.keys(nextMap).sort();
  while (keys.length > MAX_WORKSPACE_REASONING_EFFORT_ENTRIES) {
    const victim = keys.find((candidate) => candidate !== key);
    if (!victim) break;
    delete nextMap[victim];
    keys.splice(keys.indexOf(victim), 1);
  }
  return nextMap;
}

// Applies a DesktopSettingsPatch consistently with apps/desktop/src-tauri/src/commands/shell.rs for optimistic UI updates.
export function applySettingsPatch(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
): DesktopSettings {
  const providerInstances: Record<string, ProviderInstanceConfig> = {
    ...current.providerInstances,
  };
  if (patch.providerDefaults) {
    const key = patch.providerDefaults.instanceId.trim();
    const existing = key ? providerInstances[key] : undefined;
    if (existing) {
      providerInstances[key] = {
        ...existing,
        ...(patch.providerDefaults.lastPermissionMode !== undefined
          ? {
              lastPermissionMode:
                patch.providerDefaults.lastPermissionMode === "full_access"
                  ? "ask"
                  : patch.providerDefaults.lastPermissionMode,
            }
          : {}),
        ...(patch.providerDefaults.lastModelId !== undefined
          ? {
              lastModelId: patch.providerDefaults.lastModelId?.trim() || null,
            }
          : {}),
        ...(patch.providerDefaults.lastReasoningEffort !== undefined
          ? {
              lastReasoningEffort:
                patch.providerDefaults.lastReasoningEffort?.trim() || null,
            }
          : {}),
      };
    }
  }
  const workspaceReasoningEfforts = patchWorkspaceReasoningEfforts(
    current.workspaceReasoningEfforts,
    patch.workspaceReasoningEffort,
  );
  const { worktreesDirectory, previousWorktreesDirectories } =
    patchWorktreesDirectory(
      current.worktreesDirectory,
      current.previousWorktreesDirectories,
      patch.worktreesDirectory,
    );
  return {
    ...current,
    theme: patch.theme ?? current.theme,
    language: patch.language ?? current.language,
    defaultProviderInstanceId:
      patch.defaultProviderInstanceId !== undefined
        ? (patch.defaultProviderInstanceId?.trim() ?? "") || null
        : current.defaultProviderInstanceId,
    onboardingDismissed:
      patch.onboardingDismissed ?? current.onboardingDismissed,
    terminalShell:
      patch.terminalShell !== undefined
        ? patch.terminalShell !== null
          ? normalizePathInput(patch.terminalShell)
          : null
        : current.terminalShell,
    autoCheckUpdates: patch.autoCheckUpdates ?? current.autoCheckUpdates,
    autoDownloadUpdates:
      patch.autoDownloadUpdates ?? current.autoDownloadUpdates,
    autoArchiveEnabled: patch.autoArchiveEnabled ?? current.autoArchiveEnabled,
    autoArchiveAfterDays:
      patch.autoArchiveAfterDays ?? current.autoArchiveAfterDays,
    worktreesDirectory,
    previousWorktreesDirectories,
    providerInstances,
    closeToTray: patch.closeToTray ?? current.closeToTray,
    uiZoomPercent: patch.uiZoomPercent ?? current.uiZoomPercent,
    uiFontSize: patch.uiFontSize ?? current.uiFontSize,
    codeFontSize: patch.codeFontSize ?? current.codeFontSize,
    preferredExternalEditor:
      patch.preferredExternalEditor !== undefined
        ? patch.preferredExternalEditor !== null
          ? normalizePathInput(patch.preferredExternalEditor)
          : null
        : current.preferredExternalEditor,
    outboundProxy: patch.outboundProxy
      ? {
          mode: patch.outboundProxy.mode ?? current.outboundProxy.mode,
          customUrl: patch.outboundProxy.customUrl?.trim() || null,
          noProxy: patch.outboundProxy.noProxy?.trim() || null,
          username: patch.outboundProxy.username?.trim() || null,
          passwordSecretRef:
            patch.outboundProxy.password === null
              ? null
              : current.outboundProxy.passwordSecretRef,
        }
      : current.outboundProxy,
    disabledUserSkills:
      patch.disabledUserSkills !== undefined &&
      patch.disabledUserSkills !== null
        ? uniq(
            patch.disabledUserSkills
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0),
          ).sort()
        : current.disabledUserSkills,
    workspaceReasoningEfforts,
  };
}
