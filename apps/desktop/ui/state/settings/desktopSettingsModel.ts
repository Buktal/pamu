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
  DEFAULT_TERMINAL_FONT_SIZE,
  DEFAULT_UI_FONT_SIZE,
  DEFAULT_UI_ZOOM_PERCENT,
  type DesktopSettings,
  type DesktopSettingsPatch,
  MAX_COMMAND_RULES_PER_WORKSPACE,
  MAX_PREVIOUS_WORKTREE_DIRS,
  MAX_WORKSPACE_COMMAND_RULE_SCOPES,
  MAX_WORKSPACE_REASONING_EFFORT_ENTRIES,
  type ProviderInstanceConfig,
  type WorkspaceCommandRule,
} from "@pamu/contracts";
import { uniq } from "es-toolkit";
import { normalizeExecutionRootPathKey } from "@/lib/executionRoot";
import {
  BUILTIN_PROVIDER_IDS,
  createDefaultProviderConfig,
  DEFAULT_PROVIDER_ACCENT_COLOR,
  PROVIDER_DISPLAY_NAMES,
} from "@/lib/providerDescriptors";
import { normalizeFontFamilyInput } from "@/lib/theme";

/** Supported fixed auto-archive retention durations (in days). */
export type AutoArchiveRetentionDays =
  (typeof AUTO_ARCHIVE_ALLOWED_DAYS)[number];

// Checks whether a value is one of the supported fixed auto-archive retention presets.
export function isAutoArchiveRetentionDays(
  value: number,
): value is AutoArchiveRetentionDays {
  return (AUTO_ARCHIVE_ALLOWED_DAYS as readonly number[]).includes(value);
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
      costMultiplierBps: null,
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
  launchAtLogin: false,
  startMinimizedToTray: false,
  uiZoomPercent: DEFAULT_UI_ZOOM_PERCENT,
  uiFontSize: DEFAULT_UI_FONT_SIZE,
  uiFontFamily: null,
  codeFontSize: DEFAULT_CODE_FONT_SIZE,
  codeFontFamily: null,
  codeWordWrap: false,
  terminalFontSize: DEFAULT_TERMINAL_FONT_SIZE,
  terminalFontFamily: null,
  preferredExternalEditor: null,
  outboundProxy: {
    mode: "system",
    customUrl: null,
    noProxy: null,
    username: null,
    passwordSecretRef: null,
    customCaCertPath: null,
  },
  disabledUserSkills: [],
  workspaceReasoningEfforts: {},
  workspaceCommandRules: {},
  composerSendKey: "enter",
  shortcutOverrides: {},
  localMcp: {
    enabled: false,
    httpEnabled: false,
    httpBindMode: "loopback",
    httpPort: null,
    httpAuthTokenSecretRef: null,
    defaultProviderInstanceId: null,
    allowModelOverride: false,
    maxPermissionMode: "auto_edit",
    defaultUseWorktree: true,
    internalAgentBridgeEnabled: false,
  },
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

// Optimistically applies a workspaceCommandRules patch (authoritative canonical repo root key comes from host response).
function patchWorkspaceCommandRules(
  current: DesktopSettings["workspaceCommandRules"],
  patch: DesktopSettingsPatch["workspaceCommandRules"],
): DesktopSettings["workspaceCommandRules"] {
  if (!patch) return current;
  const rawPath = patch.workspacePath.trim();
  if (!rawPath) return current;
  const key =
    rawPath in current ? rawPath : normalizeExecutionRootPathKey(rawPath);
  const nextMap: Record<string, WorkspaceCommandRule[]> = { ...current };
  const existing = [...(nextMap[key] ?? [])];

  if (patch.action.type === "upsert") {
    const incoming = patch.action.rule;
    const pattern = incoming.pattern.trim();
    if (!pattern) return current;
    const normalized: WorkspaceCommandRule = {
      ...incoming,
      id: incoming.id.trim() || `rule-${Date.now()}`,
      pattern,
    };
    const idx = existing.findIndex((item) => item.id === normalized.id);
    if (idx >= 0) {
      existing[idx] = normalized;
    } else if (
      !existing.some(
        (item) =>
          item.effect === normalized.effect &&
          item.pattern === normalized.pattern,
      ) &&
      existing.length < MAX_COMMAND_RULES_PER_WORKSPACE
    ) {
      existing.push(normalized);
    }
    if (
      !(key in nextMap) &&
      Object.keys(nextMap).length >= MAX_WORKSPACE_COMMAND_RULE_SCOPES
    ) {
      return current;
    }
    nextMap[key] = existing;
    return nextMap;
  }

  if (patch.action.type === "delete") {
    const targetRuleId = patch.action.ruleId.trim();
    const filtered = existing.filter((item) => item.id !== targetRuleId);
    if (filtered.length === 0) {
      delete nextMap[key];
    } else {
      nextMap[key] = filtered;
    }
    return nextMap;
  }

  const nextRules = patch.action.rules
    .map((rule) => ({ ...rule, pattern: rule.pattern.trim() }))
    .filter((rule) => rule.pattern.length > 0)
    .slice(0, MAX_COMMAND_RULES_PER_WORKSPACE);
  if (nextRules.length === 0) {
    delete nextMap[key];
  } else {
    nextMap[key] = nextRules;
  }
  return nextMap;
}

// Applies per-instance sticky execution defaults while clamping persisted `full_access` back to `ask`.
function patchProviderInstanceDefaults(
  current: DesktopSettings["providerInstances"],
  defaultsPatch: DesktopSettingsPatch["providerDefaults"],
): Record<string, ProviderInstanceConfig> {
  const providerInstances: Record<string, ProviderInstanceConfig> = {
    ...current,
  };
  if (!defaultsPatch) return providerInstances;
  const key = defaultsPatch.instanceId.trim();
  const existing = key ? providerInstances[key] : undefined;
  if (!existing) return providerInstances;
  providerInstances[key] = {
    ...existing,
    ...(defaultsPatch.lastPermissionMode !== undefined
      ? {
          lastPermissionMode:
            defaultsPatch.lastPermissionMode === "full_access"
              ? "ask"
              : defaultsPatch.lastPermissionMode,
        }
      : {}),
    ...(defaultsPatch.lastModelId !== undefined
      ? { lastModelId: defaultsPatch.lastModelId?.trim() || null }
      : {}),
    ...(defaultsPatch.lastReasoningEffort !== undefined
      ? {
          lastReasoningEffort:
            defaultsPatch.lastReasoningEffort?.trim() || null,
        }
      : {}),
  };
  return providerInstances;
}

// Resolves an optional custom font-family patch update against the current persisted value.
function patchOptionalFontFamily(
  current: string | null,
  patched: string | null | undefined,
): string | null {
  if (patched === undefined) return current;
  const normalized = normalizeFontFamilyInput(patched);
  return normalized.valid ? normalized.value : current;
}

// Applies optimistic appearance and typography patch updates cleanly.
function patchAppearanceSettings(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
) {
  return {
    uiZoomPercent: patch.uiZoomPercent ?? current.uiZoomPercent,
    uiFontSize: patch.uiFontSize ?? current.uiFontSize,
    uiFontFamily: patchOptionalFontFamily(
      current.uiFontFamily,
      patch.uiFontFamily,
    ),
    codeFontSize: patch.codeFontSize ?? current.codeFontSize,
    codeFontFamily: patchOptionalFontFamily(
      current.codeFontFamily,
      patch.codeFontFamily,
    ),
    codeWordWrap: patch.codeWordWrap ?? current.codeWordWrap,
    terminalFontSize: patch.terminalFontSize ?? current.terminalFontSize,
    terminalFontFamily: patchOptionalFontFamily(
      current.terminalFontFamily,
      patch.terminalFontFamily,
    ),
  };
}

// Applies an outbound proxy patch while preserving three-state password and custom CA semantics.
function applyOutboundProxyPatch(
  current: DesktopSettings["outboundProxy"],
  patch: DesktopSettingsPatch["outboundProxy"],
): DesktopSettings["outboundProxy"] {
  if (!patch) return current;
  return {
    mode: patch.mode ?? current.mode,
    customUrl: patch.customUrl?.trim() || null,
    noProxy: patch.noProxy?.trim() || null,
    username: patch.username?.trim() || null,
    passwordSecretRef:
      patch.password === null || patch.password === ""
        ? null
        : current.passwordSecretRef,
    customCaCertPath:
      patch.customCaCertPath !== undefined
        ? patch.customCaCertPath !== null
          ? normalizePathInput(patch.customCaCertPath)
          : null
        : current.customCaCertPath,
  };
}

// Applies a DesktopSettingsPatch consistently with apps/desktop/src-tauri/src/commands/shell.rs for optimistic UI updates.
export function applySettingsPatch(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
): DesktopSettings {
  const providerInstances = patchProviderInstanceDefaults(
    current.providerInstances,
    patch.providerDefaults,
  );
  const workspaceReasoningEfforts = patchWorkspaceReasoningEfforts(
    current.workspaceReasoningEfforts,
    patch.workspaceReasoningEffort,
  );
  const workspaceCommandRules = patchWorkspaceCommandRules(
    current.workspaceCommandRules,
    patch.workspaceCommandRules,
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
    launchAtLogin: patch.launchAtLogin ?? current.launchAtLogin,
    startMinimizedToTray:
      patch.startMinimizedToTray ?? current.startMinimizedToTray,
    ...patchAppearanceSettings(current, patch),
    preferredExternalEditor:
      patch.preferredExternalEditor !== undefined
        ? patch.preferredExternalEditor !== null
          ? normalizePathInput(patch.preferredExternalEditor)
          : null
        : current.preferredExternalEditor,
    outboundProxy: applyOutboundProxyPatch(
      current.outboundProxy,
      patch.outboundProxy,
    ),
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
    workspaceCommandRules,
    composerSendKey: patch.composerSendKey ?? current.composerSendKey,
    shortcutOverrides:
      patch.shortcutOverrides !== undefined && patch.shortcutOverrides !== null
        ? { ...patch.shortcutOverrides }
        : current.shortcutOverrides,
  };
}
