/**
 * Pure desktop settings model and optimistic patch helpers.
 * Mirrors `core/provider-api` default built-in provider instances and
 * `apps/desktop/src-tauri/src/commands/shell.rs` settings patching rules without touching any desktop host transport.
 */

import {
  CURRENT_SETTINGS_VERSION,
  DEFAULT_CODE_FONT_SIZE,
  DEFAULT_DRIVER_ACCENT_COLOR,
  DEFAULT_UI_FONT_SIZE,
  DEFAULT_UI_ZOOM_PERCENT,
  type DesktopSettings,
  type DesktopSettingsPatch,
  MAX_PREVIOUS_WORKTREE_DIRS,
  type ProviderDriverConfig,
  type ProviderInstanceConfig,
} from "@pamu/contracts";
import { uniq } from "es-toolkit";

// Constructs a default built-in provider instance record with shared base defaults.
function makeBuiltinInstance(
  id: string,
  driver: ProviderInstanceConfig["driver"],
  displayName: string,
  accentColor: ProviderInstanceConfig["accentColor"],
  config: ProviderDriverConfig,
): ProviderInstanceConfig {
  return {
    id,
    driver,
    displayName,
    accentColor,
    enabled: true,
    builtinDefault: true,
    environment: [],
    config,
    lastPermissionMode: null,
    lastModelId: null,
    lastReasoningEffort: null,
  };
}

// Builds the 5 default built-in provider instances mirroring core/provider-api::default_builtin_instances (never seeds `acp`).
export function createDefaultBuiltinInstances(): Record<
  string,
  ProviderInstanceConfig
> {
  return {
    claude: makeBuiltinInstance(
      "claude",
      "claude",
      "Claude Code",
      DEFAULT_DRIVER_ACCENT_COLOR.claude,
      {
        driver: "claude",
        binaryPath: null,
        homePath: null,
        customModels: [],
      },
    ),
    codex: makeBuiltinInstance(
      "codex",
      "codex",
      "Codex",
      DEFAULT_DRIVER_ACCENT_COLOR.codex,
      {
        driver: "codex",
        binaryPath: null,
        homePath: null,
        shadowHomePath: null,
        customModels: [],
      },
    ),
    antigravity: makeBuiltinInstance(
      "antigravity",
      "antigravity",
      "Google Antigravity",
      DEFAULT_DRIVER_ACCENT_COLOR.antigravity,
      {
        driver: "antigravity",
        binaryPath: null,
        authMethod: "oauth-personal",
        apiKeySecretRef: null,
        gcpProject: null,
        gcpLocation: null,
        customModels: [],
      },
    ),
    opencode: makeBuiltinInstance(
      "opencode",
      "opencode",
      "OpenCode",
      DEFAULT_DRIVER_ACCENT_COLOR.opencode,
      {
        driver: "opencode",
        binaryPath: null,
        serverUrl: null,
        serverPasswordSecretRef: null,
        customModels: [],
      },
    ),
    pi: makeBuiltinInstance("pi", "pi", "Pi", DEFAULT_DRIVER_ACCENT_COLOR.pi, {
      driver: "pi",
      binaryPath: null,
      launchArgs: null,
      customModels: [],
    }),
  };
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
  },
  disabledUserSkills: [],
};

// Extracts the configured executable or command path from a typed driver config block.
export function getInstanceExecutablePath(
  instance: ProviderInstanceConfig | undefined,
): string | null {
  if (!instance) return null;
  if (instance.config.driver === "acp") {
    return instance.config.commandPath;
  }
  return instance.config.binaryPath;
}

// Returns a shallow-cloned driver config with its executable or command path replaced.
function withDriverExecutablePath(
  config: ProviderDriverConfig,
  path: string | null,
): ProviderDriverConfig {
  if (config.driver === "acp") {
    return { ...config, commandPath: path };
  }
  return { ...config, binaryPath: path };
}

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

// Normalizes a managed worktree root path into a slash-normalized deduplication key.
function normalizeWorktreeRootKey(path: string): string {
  return path.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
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
      ? normalizeWorktreeRootKey(currentDir) !==
        normalizeWorktreeRootKey(nextDir)
      : currentDir !== nextDir;
  if (changed && currentDir !== null) {
    const prevKey = normalizeWorktreeRootKey(currentDir);
    previousWorktreesDirectories = previousWorktreesDirectories.filter(
      (entry) => normalizeWorktreeRootKey(entry) !== prevKey,
    );
    previousWorktreesDirectories.push(currentDir);
  }
  if (nextDir !== null) {
    const nextKey = normalizeWorktreeRootKey(nextDir);
    previousWorktreesDirectories = previousWorktreesDirectories.filter(
      (entry) => normalizeWorktreeRootKey(entry) !== nextKey,
    );
  }
  if (previousWorktreesDirectories.length > MAX_PREVIOUS_WORKTREE_DIRS) {
    previousWorktreesDirectories = previousWorktreesDirectories.slice(
      previousWorktreesDirectories.length - MAX_PREVIOUS_WORKTREE_DIRS,
    );
  }
  return { worktreesDirectory: nextDir, previousWorktreesDirectories };
}

// Applies a DesktopSettingsPatch consistently with apps/desktop/src-tauri/src/commands/shell.rs for optimistic UI updates.
export function applySettingsPatch(
  current: DesktopSettings,
  patch: DesktopSettingsPatch,
): DesktopSettings {
  const providerInstances: Record<string, ProviderInstanceConfig> = {
    ...current.providerInstances,
  };
  if (patch.providerPath) {
    const key = patch.providerPath.provider.trim();
    const existing = providerInstances[key];
    if (existing) {
      const cleaned = patch.providerPath.executablePath
        ? normalizePathInput(patch.providerPath.executablePath)
        : null;
      providerInstances[key] = {
        ...existing,
        config: withDriverExecutablePath(existing.config, cleaned),
      };
    }
  }
  if (patch.providerDefaults) {
    const key = patch.providerDefaults.provider.trim();
    const existing = key ? providerInstances[key] : undefined;
    if (existing) {
      providerInstances[key] = {
        ...existing,
        ...(patch.providerDefaults.lastPermissionMode !== undefined
          ? { lastPermissionMode: patch.providerDefaults.lastPermissionMode }
          : {}),
        ...(patch.providerDefaults.clearModelId
          ? { lastModelId: null }
          : patch.providerDefaults.lastModelId !== undefined
            ? {
                lastModelId: patch.providerDefaults.lastModelId?.trim() || null,
              }
            : {}),
        ...(patch.providerDefaults.clearReasoningEffort
          ? { lastReasoningEffort: null }
          : patch.providerDefaults.lastReasoningEffort !== undefined
            ? {
                lastReasoningEffort:
                  patch.providerDefaults.lastReasoningEffort?.trim() || null,
              }
            : {}),
      };
    }
  }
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
        ? patch.defaultProviderInstanceId.trim() || null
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
          mode: patch.outboundProxy.mode,
          customUrl: patch.outboundProxy.customUrl?.trim() || null,
          noProxy: patch.outboundProxy.noProxy?.trim() || null,
        }
      : current.outboundProxy,
    disabledUserSkills:
      patch.disabledUserSkills !== undefined
        ? uniq(
            patch.disabledUserSkills
              .map((entry) => entry.trim())
              .filter((entry) => entry.length > 0),
          ).sort()
        : current.disabledUserSkills,
  };
}
