/**
 * Dedicated Zustand store owning persisted desktop settings mirror, host metadata,
 * startup hydration, optimistic settings commits with rollback, live system-theme watching,
 * and Provider instance CRUD actions. Surfaces errors via `appToast`.
 */

import {
  type ComposerSendKey,
  type CreateProviderInstanceInput,
  DEFAULT_UI_ZOOM_PERCENT,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type HostInfo,
  type LanguagePreference,
  type LocalMcpSettingsPatch,
  type LocalMcpStateSnapshot,
  MAX_UI_ZOOM_PERCENT,
  MIN_UI_ZOOM_PERCENT,
  type OutboundProxySettingsPatch,
  type PermissionMode,
  type ProviderInstanceConfig,
  type ShortcutBindingOverride,
  type ThemePreference,
  type UpdateProviderInstanceInput,
  type WorkspaceCommandRule,
} from "@pamu/contracts";
import { clamp, Mutex } from "es-toolkit";
import { create, type StoreApi } from "zustand";
import {
  createProviderInstance as createHostProviderInstance,
  deleteProviderInstance as deleteHostProviderInstance,
  getDesktopSettings,
  getHostInfo,
  openLocalLogDir,
  rebindLocalMcpHttpPort as rebindHostLocalMcpHttpPort,
  regenerateLocalMcpHttpToken as regenerateHostLocalMcpHttpToken,
  setDefaultProviderInstance as setHostDefaultProviderInstance,
  updateDesktopSettings,
  updateLocalMcpSettings as updateHostLocalMcpSettings,
  updateProviderInstance as updateHostProviderInstance,
} from "@/agent/shell";
import {
  applyThemePreference,
  applyTypographyPreferences,
  normalizeCodeFontSize,
  normalizeFontFamilyInput,
  normalizeTerminalFontSize,
  normalizeUiFontSize,
  watchSystemTheme,
} from "@/lib/theme";
import { useLifecycleStore } from "@/state/lifecycleStore";
import { useNavigationStore } from "@/state/navigationStore";
import { appToast } from "@/state/toast";
import {
  type AutoArchiveRetentionDays,
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "./desktopSettingsModel";

export interface SettingsStoreState {
  hydrated: boolean;
  settings: DesktopSettings;
  hostInfo: HostInfo;
  bootstrap: () => Promise<void>;
  reloadSettings: () => Promise<void>;
  updateLocalMcpSettings: (
    patch: LocalMcpSettingsPatch,
  ) => Promise<LocalMcpStateSnapshot | null>;
  rebindLocalMcpHttpPort: () => Promise<LocalMcpStateSnapshot | null>;
  regenerateLocalMcpHttpToken: () => Promise<LocalMcpStateSnapshot | null>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  cycleTheme: () => Promise<void>;
  setLanguage: (language: LanguagePreference) => Promise<void>;
  setTerminalShell: (terminalShell: string | null) => Promise<boolean>;
  setWorktreesDirectory: (
    worktreesDirectory: string | null,
  ) => Promise<boolean>;
  setAutoCheckUpdates: (autoCheckUpdates: boolean) => Promise<boolean>;
  setAutoDownloadUpdates: (enabled: boolean) => Promise<boolean>;
  setAutoArchiveEnabled: (enabled: boolean) => Promise<boolean>;
  setAutoArchiveAfterDays: (days: AutoArchiveRetentionDays) => Promise<boolean>;
  setCloseToTray: (closeToTray: boolean) => Promise<boolean>;
  setLaunchAtLogin: (launchAtLogin: boolean) => Promise<boolean>;
  setStartMinimizedToTray: (startMinimizedToTray: boolean) => Promise<boolean>;
  setUiZoomPercent: (uiZoomPercent: number) => Promise<boolean>;
  adjustUiZoom: (deltaPercent: number) => Promise<boolean>;
  resetUiZoom: () => Promise<boolean>;
  setUiFontSize: (uiFontSize: number) => Promise<boolean>;
  setUiFontFamily: (uiFontFamily: string | null) => Promise<boolean>;
  setCodeFontSize: (codeFontSize: number) => Promise<boolean>;
  setCodeFontFamily: (codeFontFamily: string | null) => Promise<boolean>;
  setCodeWordWrap: (codeWordWrap: boolean) => Promise<boolean>;
  setTerminalFontSize: (terminalFontSize: number) => Promise<boolean>;
  setTerminalFontFamily: (
    terminalFontFamily: string | null,
  ) => Promise<boolean>;
  setOutboundProxy: (
    outboundProxy: OutboundProxySettingsPatch,
    options?: SettingsPatchOptions,
  ) => Promise<boolean>;
  setComposerSendKey: (composerSendKey: ComposerSendKey) => Promise<boolean>;
  setShortcutOverride: (
    shortcutId: string,
    binding: ShortcutBindingOverride | null,
  ) => Promise<boolean>;
  resetAllShortcuts: () => Promise<boolean>;
  setDisabledUserSkills: (disabledUserSkills: string[]) => Promise<boolean>;
  setWorkspaceReasoningEffort: (
    scopeKey: string,
    reasoningEffort: string | null,
  ) => Promise<boolean>;
  upsertWorkspaceCommandRule: (
    workspacePath: string,
    rule: WorkspaceCommandRule,
  ) => Promise<boolean>;
  deleteWorkspaceCommandRule: (
    workspacePath: string,
    ruleId: string,
  ) => Promise<boolean>;
  replaceWorkspaceCommandRules: (
    workspacePath: string,
    rules: WorkspaceCommandRule[],
  ) => Promise<boolean>;
  setProviderDefaultPermissionMode: (
    instanceId: string,
    permissionMode: PermissionMode,
  ) => Promise<boolean>;
  setProviderExecutionDefaults: (
    instanceId: string,
    defaults: {
      lastPermissionMode?: PermissionMode | null;
      lastModelId?: string | null;
      lastReasoningEffort?: string | null;
    },
  ) => Promise<boolean>;
  setDefaultProviderInstance: (instanceId: string | null) => Promise<boolean>;
  createProviderInstance: (
    input: CreateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  updateProviderInstance: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  deleteProviderInstance: (instanceId: string) => Promise<boolean>;
  completeOnboarding: (defaultInstanceId?: string) => Promise<boolean>;
  openLogDir: () => Promise<void>;
}

export const INITIAL_HOST_INFO: HostInfo = {
  version: "0.1.0",
  platform: "windows",
  logDir: null,
  trayAvailable: true,
};

const THEME_CYCLE: readonly ThemePreference[] = ["system", "light", "dark"];

// Starts watching OS theme changes synchronized with `useSettingsStore.settings.theme` and returns a disposer.
export function subscribeSettingsThemeSync(): () => void {
  let stopWatch = watchSystemTheme(useSettingsStore.getState().settings.theme);
  const unsubscribe = useSettingsStore.subscribe((next, prev) => {
    if (next.settings.theme !== prev.settings.theme) {
      stopWatch();
      stopWatch = watchSystemTheme(next.settings.theme);
    }
  });
  return () => {
    unsubscribe();
    stopWatch();
  };
}

// Serializes bootstrap, reloads, and every settings mutation in strict FIFO order via `es-toolkit` `Mutex`.
const settingsMutex = new Mutex();

// Runs one asynchronous settings operation inside the serialized `es-toolkit` `Mutex` critical section.
async function enqueueSettingsMutation<T>(task: () => Promise<T>): Promise<T> {
  await settingsMutex.acquire();
  try {
    return await task();
  } finally {
    settingsMutex.release();
  }
}

interface SettingsPatchOptions {
  onError?: (error: unknown) => void;
  suppressToast?: boolean;
}

// Applies a single settings patch optimistically inside an already-queued slot and restores prior state on error.
async function runSettingsPatch(
  get: () => SettingsStoreState,
  set: (partial: Partial<SettingsStoreState>) => void,
  patch: DesktopSettingsPatch,
  options?: SettingsPatchOptions,
): Promise<boolean> {
  const previous = get().settings;
  const optimistic = applySettingsPatch(previous, patch);
  applyThemePreference(optimistic.theme);
  applyTypographyPreferences(optimistic);
  set({ settings: optimistic });

  try {
    const saved = await updateDesktopSettings(patch);
    applyThemePreference(saved.theme);
    applyTypographyPreferences(saved);
    set({ settings: saved });
    if (patch.outboundProxy !== undefined) {
      void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
    }
    return true;
  } catch (error) {
    applyThemePreference(previous.theme);
    applyTypographyPreferences(previous);
    set({ settings: previous });
    options?.onError?.(error);
    if (!options?.suppressToast) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
    return false;
  }
}

// Applies a settings patch optimistically, persists via IPC in FIFO order, and restores prior state on error.
function commitSettingsPatch(
  get: () => SettingsStoreState,
  set: (partial: Partial<SettingsStoreState>) => void,
  patch: DesktopSettingsPatch,
  options?: SettingsPatchOptions,
): Promise<boolean> {
  return enqueueSettingsMutation(() =>
    runSettingsPatch(get, set, patch, options),
  );
}

type SettingsStoreSet = StoreApi<SettingsStoreState>["setState"];
type SettingsStoreGet = StoreApi<SettingsStoreState>["getState"];

// Loads persisted settings and host metadata once on startup inside the serialized settings mutex.
function bootstrapHostSettings(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
): Promise<void> {
  return enqueueSettingsMutation(async () => {
    if (get().hydrated) return;
    try {
      const [settings, hostInfo] = await Promise.all([
        getDesktopSettings(),
        getHostInfo(),
      ]);
      applyThemePreference(settings.theme);
      applyTypographyPreferences(settings);
      set({ hydrated: true, settings, hostInfo });
    } catch (error) {
      applyThemePreference(DEFAULT_DESKTOP_SETTINGS.theme);
      applyTypographyPreferences(DEFAULT_DESKTOP_SETTINGS);
      set({ hydrated: true });
      appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
    }
  });
}

// Refreshes persisted desktop settings from the host inside the serialized commit chain.
function reloadHostSettings(set: SettingsStoreSet): Promise<void> {
  return enqueueSettingsMutation(async () => {
    try {
      const settings = await getDesktopSettings();
      applyThemePreference(settings.theme);
      applyTypographyPreferences(settings);
      set({ hydrated: true, settings });
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
    }
  });
}

// Cycles through system -> light -> dark inside the queued write chain.
async function cycleSettingsTheme(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
): Promise<void> {
  await enqueueSettingsMutation(async () => {
    const current = get().settings.theme;
    const next =
      THEME_CYCLE[(THEME_CYCLE.indexOf(current) + 1) % THEME_CYCLE.length];
    await runSettingsPatch(get, set, { theme: next });
  });
}

// Steps UI zoom by deltaPercent clamped to [80, 150] inside the queued write chain.
function adjustSettingsUiZoom(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  deltaPercent: number,
): Promise<boolean> {
  return enqueueSettingsMutation(async () => {
    const currentZoom = get().settings.uiZoomPercent;
    const next = clamp(
      Math.round(currentZoom + deltaPercent),
      MIN_UI_ZOOM_PERCENT,
      MAX_UI_ZOOM_PERCENT,
    );
    if (next === currentZoom) return true;
    return runSettingsPatch(get, set, { uiZoomPercent: next });
  });
}

// Persists UI font size after checking equality inside the serialized mutex so rapid reversals never drop updates.
function commitUiFontSize(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  uiFontSize: number,
): Promise<boolean> {
  const clamped = normalizeUiFontSize(uiFontSize);
  return enqueueSettingsMutation(async () => {
    if (get().settings.uiFontSize === clamped) return true;
    return runSettingsPatch(get, set, { uiFontSize: clamped });
  });
}

// Persists code font size after checking equality inside the serialized mutex so rapid reversals never drop updates.
function commitCodeFontSize(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  codeFontSize: number,
): Promise<boolean> {
  const clamped = normalizeCodeFontSize(codeFontSize);
  return enqueueSettingsMutation(async () => {
    if (get().settings.codeFontSize === clamped) return true;
    return runSettingsPatch(get, set, { codeFontSize: clamped });
  });
}

// Persists independent terminal font size inside the serialized mutex.
function commitTerminalFontSize(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  terminalFontSize: number,
): Promise<boolean> {
  const clamped = normalizeTerminalFontSize(terminalFontSize);
  return enqueueSettingsMutation(async () => {
    if (get().settings.terminalFontSize === clamped) return true;
    return runSettingsPatch(get, set, { terminalFontSize: clamped });
  });
}

// Normalizes and persists one optional custom font-family preference inside the serialized mutex.
function commitFontFamily(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  key: "uiFontFamily" | "codeFontFamily" | "terminalFontFamily",
  rawValue: string | null,
): Promise<boolean> {
  const normalized = normalizeFontFamilyInput(rawValue);
  if (!normalized.valid) return Promise.resolve(false);
  return enqueueSettingsMutation(async () => {
    if (get().settings[key] === normalized.value) return true;
    return runSettingsPatch(get, set, { [key]: normalized.value });
  });
}

// Resets UI zoom back to 100% inside the queued write chain.
function resetSettingsUiZoom(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
): Promise<boolean> {
  return enqueueSettingsMutation(async () => {
    if (get().settings.uiZoomPercent === DEFAULT_UI_ZOOM_PERCENT) {
      return true;
    }
    return runSettingsPatch(get, set, {
      uiZoomPercent: DEFAULT_UI_ZOOM_PERCENT,
    });
  });
}

// Persists the user's preferred active provider instance in FIFO order with rollback on error.
function commitDefaultProviderInstance(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  instanceId: string | null,
): Promise<boolean> {
  return enqueueSettingsMutation(async () => {
    const previous = get().settings;
    const normalized = instanceId?.trim() || null;
    set({
      settings: {
        ...previous,
        defaultProviderInstanceId: normalized,
      },
    });
    try {
      const saved = await setHostDefaultProviderInstance(normalized);
      set({ settings: saved });
      return true;
    } catch (error) {
      set({ settings: previous });
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return false;
    }
  });
}

// Creates a named provider instance via host IPC inside the queued write chain and focuses it in Settings.
function commitCreateProviderInstance(
  set: SettingsStoreSet,
  input: CreateProviderInstanceInput,
): Promise<ProviderInstanceConfig | null> {
  return enqueueSettingsMutation(async () => {
    try {
      const created = await createHostProviderInstance(input);
      set((state) => ({
        settings: {
          ...state.settings,
          providerInstances: {
            ...state.settings.providerInstances,
            [created.id]: created,
          },
        },
      }));
      useNavigationStore.getState().setSelectedSettingsInstanceId(created.id);
      void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
      return created;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return null;
    }
  });
}

// Updates an existing provider instance with 3-state secret patch handling inside the queued write chain.
function commitUpdateProviderInstance(
  set: SettingsStoreSet,
  input: UpdateProviderInstanceInput,
): Promise<ProviderInstanceConfig | null> {
  return enqueueSettingsMutation(async () => {
    try {
      const updated = await updateHostProviderInstance(input);
      set((state) => ({
        settings: {
          ...state.settings,
          providerInstances: {
            ...state.settings.providerInstances,
            [updated.id]: updated,
          },
        },
      }));
      void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
      return updated;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return null;
    }
  });
}

// Deletes any configured provider instance, clears its secret files, and reconciles selection inside the queued write chain.
function commitDeleteProviderInstance(
  set: SettingsStoreSet,
  instanceId: string,
): Promise<boolean> {
  return enqueueSettingsMutation(async () => {
    try {
      await deleteHostProviderInstance(instanceId);
      let remainingIds: string[] = [];
      set((state) => {
        const nextInstances = { ...state.settings.providerInstances };
        delete nextInstances[instanceId];
        remainingIds = Object.keys(nextInstances);
        const nextDefault =
          state.settings.defaultProviderInstanceId === instanceId
            ? (Object.values(nextInstances)
                .filter((inst) => inst.enabled)
                .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
                ?.id ?? null)
            : state.settings.defaultProviderInstanceId;
        return {
          settings: {
            ...state.settings,
            providerInstances: nextInstances,
            defaultProviderInstanceId: nextDefault,
          },
        };
      });
      useNavigationStore
        .getState()
        .reconcileDeletedInstance(instanceId, remainingIds);
      void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
      return true;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return false;
    }
  });
}

// Updates or clears a single user shortcut override inside the serialized settings write queue.
function commitShortcutOverride(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
  shortcutId: string,
  binding: ShortcutBindingOverride | null,
): Promise<boolean> {
  return enqueueSettingsMutation(async () => {
    const nextOverrides = { ...get().settings.shortcutOverrides };
    if (binding === null) {
      delete nextOverrides[shortcutId];
    } else {
      nextOverrides[shortcutId] = binding;
    }
    return runSettingsPatch(get, set, { shortcutOverrides: nextOverrides });
  });
}

// Runs one Local MCP host mutation inside the global settings mutex and syncs returned settings into store state.
function commitLocalMcpMutation(
  set: SettingsStoreSet,
  task: () => Promise<LocalMcpStateSnapshot>,
): Promise<LocalMcpStateSnapshot | null> {
  return enqueueSettingsMutation(async () => {
    try {
      const snapshot = await task();
      set((state) => ({
        settings: { ...state.settings, localMcp: snapshot.settings },
      }));
      void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
      return snapshot;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return null;
    }
  });
}

// Requests the desktop host to open the writable local log directory.
async function openSettingsLogDir(): Promise<void> {
  try {
    await openLocalLogDir();
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.openLogDirFailed");
  }
}

// Builds provider-instance, workspace command-rule, and onboarding actions for `useSettingsStore`.
function createProviderAndRuleSettingsActions(
  set: SettingsStoreSet,
  get: SettingsStoreGet,
): Pick<
  SettingsStoreState,
  | "setDisabledUserSkills"
  | "setWorkspaceReasoningEffort"
  | "upsertWorkspaceCommandRule"
  | "deleteWorkspaceCommandRule"
  | "replaceWorkspaceCommandRules"
  | "setProviderDefaultPermissionMode"
  | "setProviderExecutionDefaults"
  | "setDefaultProviderInstance"
  | "createProviderInstance"
  | "updateProviderInstance"
  | "deleteProviderInstance"
  | "completeOnboarding"
> {
  return {
    setDisabledUserSkills: (disabledUserSkills) =>
      commitSettingsPatch(get, set, { disabledUserSkills }),
    setWorkspaceReasoningEffort: (scopeKey, reasoningEffort) =>
      commitSettingsPatch(get, set, {
        workspaceReasoningEffort: {
          scopeKey,
          reasoningEffort: reasoningEffort?.trim() || null,
        },
      }),
    upsertWorkspaceCommandRule: (workspacePath, rule) =>
      commitSettingsPatch(get, set, {
        workspaceCommandRules: {
          workspacePath,
          action: { type: "upsert", rule },
        },
      }),
    deleteWorkspaceCommandRule: (workspacePath, ruleId) =>
      commitSettingsPatch(get, set, {
        workspaceCommandRules: {
          workspacePath,
          action: { type: "delete", ruleId },
        },
      }),
    replaceWorkspaceCommandRules: (workspacePath, rules) =>
      commitSettingsPatch(get, set, {
        workspaceCommandRules: {
          workspacePath,
          action: { type: "replace", rules },
        },
      }),
    setProviderDefaultPermissionMode: (instanceId, permissionMode) =>
      commitSettingsPatch(get, set, {
        providerDefaults: { instanceId, lastPermissionMode: permissionMode },
      }),
    setProviderExecutionDefaults: (instanceId, defaults) =>
      commitSettingsPatch(get, set, {
        providerDefaults: {
          instanceId,
          ...(defaults.lastPermissionMode !== undefined
            ? { lastPermissionMode: defaults.lastPermissionMode }
            : {}),
          ...(defaults.lastModelId !== undefined
            ? { lastModelId: defaults.lastModelId }
            : {}),
          ...(defaults.lastReasoningEffort !== undefined
            ? { lastReasoningEffort: defaults.lastReasoningEffort }
            : {}),
        },
      }),
    setDefaultProviderInstance: (instanceId) =>
      commitDefaultProviderInstance(get, set, instanceId),
    createProviderInstance: (input) => commitCreateProviderInstance(set, input),
    updateProviderInstance: (input) => commitUpdateProviderInstance(set, input),
    deleteProviderInstance: (instanceId) =>
      commitDeleteProviderInstance(set, instanceId),
    completeOnboarding: (defaultInstanceId) =>
      commitSettingsPatch(get, set, {
        onboardingDismissed: true,
        ...(defaultInstanceId
          ? { defaultProviderInstanceId: defaultInstanceId }
          : {}),
      }),
  };
}

// Builds theme, zoom, font-size, font-family, and default code-wrap mutations for `useSettingsStore`.
function createAppearanceSettingsActions(
  get: SettingsStoreGet,
  set: SettingsStoreSet,
) {
  return {
    setTheme: async (theme: ThemePreference) => {
      await commitSettingsPatch(get, set, { theme });
    },
    cycleTheme: () => cycleSettingsTheme(get, set),
    setUiZoomPercent: (uiZoomPercent: number) => {
      const clamped = clamp(
        Math.round(uiZoomPercent),
        MIN_UI_ZOOM_PERCENT,
        MAX_UI_ZOOM_PERCENT,
      );
      return commitSettingsPatch(get, set, { uiZoomPercent: clamped });
    },
    adjustUiZoom: (deltaPercent: number) =>
      adjustSettingsUiZoom(get, set, deltaPercent),
    resetUiZoom: () => resetSettingsUiZoom(get, set),
    setUiFontSize: (uiFontSize: number) =>
      commitUiFontSize(get, set, uiFontSize),
    setUiFontFamily: (uiFontFamily: string | null) =>
      commitFontFamily(get, set, "uiFontFamily", uiFontFamily),
    setCodeFontSize: (codeFontSize: number) =>
      commitCodeFontSize(get, set, codeFontSize),
    setCodeFontFamily: (codeFontFamily: string | null) =>
      commitFontFamily(get, set, "codeFontFamily", codeFontFamily),
    setCodeWordWrap: (codeWordWrap: boolean) =>
      commitSettingsPatch(get, set, { codeWordWrap }),
    setTerminalFontSize: (terminalFontSize: number) =>
      commitTerminalFontSize(get, set, terminalFontSize),
    setTerminalFontFamily: (terminalFontFamily: string | null) =>
      commitFontFamily(get, set, "terminalFontFamily", terminalFontFamily),
  };
}

// Creates serialized local MCP settings mutations routed through the global settings mutex.
function createLocalMcpSettingsActions(
  set: SettingsStoreSet,
): Pick<
  SettingsStoreState,
  | "updateLocalMcpSettings"
  | "rebindLocalMcpHttpPort"
  | "regenerateLocalMcpHttpToken"
> {
  return {
    updateLocalMcpSettings: (patch) =>
      commitLocalMcpMutation(set, () => updateHostLocalMcpSettings(patch)),
    rebindLocalMcpHttpPort: () =>
      commitLocalMcpMutation(set, () => rebindHostLocalMcpHttpPort()),
    regenerateLocalMcpHttpToken: () =>
      commitLocalMcpMutation(set, () => regenerateHostLocalMcpHttpToken()),
  };
}

// Zustand store managing desktop host settings, optimistic persistence, and Provider instance CRUD.
export const useSettingsStore = create<SettingsStoreState>((set, get) => ({
  hydrated: false,
  settings: DEFAULT_DESKTOP_SETTINGS,
  hostInfo: INITIAL_HOST_INFO,

  bootstrap: () => bootstrapHostSettings(get, set),
  reloadSettings: () => reloadHostSettings(set),
  ...createLocalMcpSettingsActions(set),
  ...createAppearanceSettingsActions(get, set),
  setLanguage: async (language) => {
    await commitSettingsPatch(get, set, { language });
  },
  setTerminalShell: (terminalShell) =>
    commitSettingsPatch(get, set, { terminalShell }),
  setWorktreesDirectory: (worktreesDirectory) =>
    commitSettingsPatch(get, set, { worktreesDirectory }),
  setAutoCheckUpdates: (autoCheckUpdates) =>
    commitSettingsPatch(get, set, { autoCheckUpdates }),
  setAutoDownloadUpdates: (autoDownloadUpdates) =>
    commitSettingsPatch(get, set, { autoDownloadUpdates }),
  setAutoArchiveEnabled: (autoArchiveEnabled) =>
    commitSettingsPatch(get, set, { autoArchiveEnabled }),
  setAutoArchiveAfterDays: (autoArchiveAfterDays) =>
    commitSettingsPatch(get, set, { autoArchiveAfterDays }),
  setCloseToTray: (closeToTray) =>
    commitSettingsPatch(get, set, { closeToTray }),
  setLaunchAtLogin: (launchAtLogin) =>
    commitSettingsPatch(get, set, { launchAtLogin }),
  setStartMinimizedToTray: (startMinimizedToTray) =>
    commitSettingsPatch(get, set, { startMinimizedToTray }),
  setOutboundProxy: (outboundProxy, options) =>
    commitSettingsPatch(get, set, { outboundProxy }, options),
  setComposerSendKey: (composerSendKey) =>
    commitSettingsPatch(get, set, { composerSendKey }),
  setShortcutOverride: (shortcutId, binding) =>
    commitShortcutOverride(get, set, shortcutId, binding),
  resetAllShortcuts: () =>
    commitSettingsPatch(get, set, {
      composerSendKey: "enter",
      shortcutOverrides: {},
    }),
  ...createProviderAndRuleSettingsActions(set, get),
  openLogDir: () => openSettingsLogDir(),
}));
