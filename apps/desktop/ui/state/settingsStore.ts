/**
 * Dedicated Zustand store owning persisted desktop settings mirror, host metadata,
 * startup hydration, optimistic settings commits with rollback, live system-theme watching,
 * and Provider instance CRUD actions. Surfaces errors via `appToast`.
 */

import {
  type CreateProviderInstanceInput,
  DEFAULT_UI_ZOOM_PERCENT,
  type DesktopSettings,
  type DesktopSettingsPatch,
  type HostInfo,
  type LanguagePreference,
  MAX_UI_ZOOM_PERCENT,
  MIN_UI_ZOOM_PERCENT,
  type OutboundProxySettings,
  type PermissionMode,
  type ProviderInstanceConfig,
  type ThemePreference,
  type UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { create } from "zustand";
import {
  applySettingsPatch,
  createProviderInstance as createHostProviderInstance,
  DEFAULT_DESKTOP_SETTINGS,
  deleteProviderInstance as deleteHostProviderInstance,
  getDesktopSettings,
  getHostInfo,
  openLocalLogDir,
  setDefaultProviderInstance as setHostDefaultProviderInstance,
  updateDesktopSettings,
  updateProviderInstance as updateHostProviderInstance,
} from "@/agent/shell";
import { applyThemePreference, watchSystemTheme } from "@/lib/theme";
import { useNavigationStore } from "./navigationStore";
import { appToast } from "./toast";

export interface SettingsStoreState {
  hydrated: boolean;
  settings: DesktopSettings;
  hostInfo: HostInfo;
  bootstrap: () => Promise<void>;
  setTheme: (theme: ThemePreference) => Promise<void>;
  cycleTheme: () => Promise<void>;
  setLanguage: (language: LanguagePreference) => Promise<void>;
  setTerminalShell: (terminalShell: string | null) => Promise<boolean>;
  setWorktreesDirectory: (
    worktreesDirectory: string | null,
  ) => Promise<boolean>;
  setAutoCheckUpdates: (autoCheckUpdates: boolean) => Promise<boolean>;
  setCloseToTray: (closeToTray: boolean) => Promise<boolean>;
  setUiZoomPercent: (uiZoomPercent: number) => Promise<boolean>;
  adjustUiZoom: (deltaPercent: number) => Promise<boolean>;
  resetUiZoom: () => Promise<boolean>;
  setPreferredExternalEditor: (editor: string | null) => Promise<boolean>;
  setOutboundProxy: (outboundProxy: OutboundProxySettings) => Promise<boolean>;
  setDisabledUserSkills: (disabledUserSkills: string[]) => Promise<boolean>;
  setProviderExecutablePath: (
    provider: string,
    executablePath: string | null,
  ) => Promise<boolean>;
  setProviderDefaultPermissionMode: (
    provider: string,
    permissionMode: PermissionMode,
  ) => Promise<boolean>;
  setProviderExecutionDefaults: (
    provider: string,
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
  openProviderSettings: (instanceId?: string) => void;
  completeOnboarding: (defaultInstanceId?: string) => Promise<boolean>;
  openLogDir: () => Promise<void>;
}

export const INITIAL_HOST_INFO: HostInfo = {
  version: "0.1.0",
  platform: "windows",
  logDir: null,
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

// Serializes concurrent settings patch commits so rapid sequential edits never clobber each other.
let settingsCommitChain: Promise<void> = Promise.resolve();

// Applies a settings patch optimistically, persists via IPC in FIFO order, and restores prior state on error.
function commitSettingsPatch(
  get: () => SettingsStoreState,
  set: (partial: Partial<SettingsStoreState>) => void,
  patch: DesktopSettingsPatch,
): Promise<boolean> {
  const run = async (): Promise<boolean> => {
    const previous = get().settings;
    const optimistic = applySettingsPatch(previous, patch);
    applyThemePreference(optimistic.theme);
    set({ settings: optimistic });

    try {
      const saved = await updateDesktopSettings(patch);
      applyThemePreference(saved.theme);
      set({ settings: saved });
      return true;
    } catch {
      applyThemePreference(previous.theme);
      set({ settings: previous });
      appToast.errorKey("errors.saveSettingsFailed");
      return false;
    }
  };
  const pending = settingsCommitChain.then(run, run);
  settingsCommitChain = pending.then(
    () => {},
    () => {},
  );
  return pending;
}

// Zustand store managing desktop host settings, optimistic persistence, and Provider instance CRUD.
export const useSettingsStore = create<SettingsStoreState>((set, get) => ({
  hydrated: false,
  settings: DEFAULT_DESKTOP_SETTINGS,
  hostInfo: INITIAL_HOST_INFO,

  // Loads persisted settings and host metadata once on startup.
  bootstrap: async () => {
    try {
      const [settings, hostInfo] = await Promise.all([
        getDesktopSettings(),
        getHostInfo(),
      ]);
      applyThemePreference(settings.theme);
      set({
        hydrated: true,
        settings,
        hostInfo,
      });
    } catch {
      applyThemePreference(DEFAULT_DESKTOP_SETTINGS.theme);
      set({ hydrated: true });
      appToast.errorKey("errors.loadSettingsFailed");
    }
  },

  // Applies and persists a theme preference update with rollback on host failure.
  setTheme: async (theme) => {
    await commitSettingsPatch(get, set, { theme });
  },

  // Cycles through system -> light -> dark from the sidebar footer shortcut.
  cycleTheme: async () => {
    const current = get().settings.theme;
    const next =
      THEME_CYCLE[(THEME_CYCLE.indexOf(current) + 1) % THEME_CYCLE.length];
    await commitSettingsPatch(get, set, { theme: next });
  },

  // Applies and persists a language preference update with rollback on host failure.
  setLanguage: async (language) => {
    await commitSettingsPatch(get, set, { language });
  },

  // Persists or clears the optional default terminal shell override with rollback on host failure.
  setTerminalShell: async (terminalShell) =>
    commitSettingsPatch(get, set, { terminalShell }),

  // Persists or clears the optional custom managed worktree root directory with rollback on host failure.
  setWorktreesDirectory: async (worktreesDirectory) =>
    commitSettingsPatch(get, set, { worktreesDirectory }),

  // Persists the startup auto-check updates preference with rollback on host failure.
  setAutoCheckUpdates: async (autoCheckUpdates) =>
    commitSettingsPatch(get, set, { autoCheckUpdates }),

  // Persists whether closing the window hides to the system tray on Windows/Linux.
  setCloseToTray: async (closeToTray) =>
    commitSettingsPatch(get, set, { closeToTray }),

  // Persists a clamped WebView zoom percentage (80–150) and updates native zoom immediately.
  setUiZoomPercent: async (uiZoomPercent) => {
    const clamped = Math.min(
      MAX_UI_ZOOM_PERCENT,
      Math.max(MIN_UI_ZOOM_PERCENT, Math.round(uiZoomPercent)),
    );
    return commitSettingsPatch(get, set, { uiZoomPercent: clamped });
  },

  // Steps UI zoom by deltaPercent (e.g. +10 or -10) clamped to [80, 150].
  adjustUiZoom: async (deltaPercent) => {
    const next = Math.min(
      MAX_UI_ZOOM_PERCENT,
      Math.max(
        MIN_UI_ZOOM_PERCENT,
        Math.round(get().settings.uiZoomPercent + deltaPercent),
      ),
    );
    if (next === get().settings.uiZoomPercent) return true;
    return commitSettingsPatch(get, set, { uiZoomPercent: next });
  },

  // Resets UI zoom back to 100%.
  resetUiZoom: async () => {
    if (get().settings.uiZoomPercent === DEFAULT_UI_ZOOM_PERCENT) return true;
    return commitSettingsPatch(get, set, {
      uiZoomPercent: DEFAULT_UI_ZOOM_PERCENT,
    });
  },

  // Persists or clears the preferred external editor command/path.
  setPreferredExternalEditor: async (preferredExternalEditor) =>
    commitSettingsPatch(get, set, { preferredExternalEditor }),

  // Persists the global outbound HTTP/HTTPS/SOCKS5 proxy policy.
  setOutboundProxy: async (outboundProxy) =>
    commitSettingsPatch(get, set, { outboundProxy }),

  // Persists the sorted list of disabled user-global skill names.
  setDisabledUserSkills: async (disabledUserSkills) =>
    commitSettingsPatch(get, set, { disabledUserSkills }),

  // Persists or resets a custom CLI executable path override for a single provider.
  setProviderExecutablePath: async (provider, executablePath) =>
    commitSettingsPatch(get, set, {
      providerPath: { provider, executablePath },
    }),

  // Persists the last successfully submitted permission mode seed for one provider.
  setProviderDefaultPermissionMode: async (provider, permissionMode) =>
    commitSettingsPatch(get, set, {
      providerDefaults: { provider, lastPermissionMode: permissionMode },
    }),

  // Persists the last successfully submitted permission mode, model, and reasoning effort seeds for one provider.
  setProviderExecutionDefaults: async (provider, defaults) =>
    commitSettingsPatch(get, set, {
      providerDefaults: {
        provider,
        ...(defaults.lastPermissionMode !== undefined
          ? { lastPermissionMode: defaults.lastPermissionMode }
          : {}),
        ...(defaults.lastModelId !== undefined
          ? {
              lastModelId: defaults.lastModelId,
              clearModelId: defaults.lastModelId === null,
            }
          : {}),
        ...(defaults.lastReasoningEffort !== undefined
          ? {
              lastReasoningEffort: defaults.lastReasoningEffort,
              clearReasoningEffort: defaults.lastReasoningEffort === null,
            }
          : {}),
      },
    }),

  // Persists the user's preferred active provider instance for the workbench composer.
  setDefaultProviderInstance: async (instanceId) => {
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
  },

  // Creates a new named provider instance via host IPC and focuses it in Settings.
  createProviderInstance: async (input) => {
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
      return created;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return null;
    }
  },

  // Updates an existing provider instance with 3-state secret patch handling via host IPC.
  updateProviderInstance: async (input) => {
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
      return updated;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return null;
    }
  },

  // Deletes a custom provider instance, clears its secret files on the host, and reconciles active selection.
  deleteProviderInstance: async (instanceId) => {
    try {
      await deleteHostProviderInstance(instanceId);
      let remainingIds: string[] = [];
      set((state) => {
        const nextInstances = { ...state.settings.providerInstances };
        delete nextInstances[instanceId];
        remainingIds = Object.keys(nextInstances);
        const nextDefault =
          state.settings.defaultProviderInstanceId === instanceId
            ? null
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
      return true;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      return false;
    }
  },

  // Opens Agent Marketplace -> Instance Management, validating optional instanceId against configured instances.
  openProviderSettings: (instanceId) => {
    const availableIds = Object.keys(get().settings.providerInstances);
    useNavigationStore
      .getState()
      .openProviderSettings(instanceId, availableIds);
  },

  // Atomically marks onboarding finished and optionally records the chosen default provider instance.
  completeOnboarding: async (defaultInstanceId) =>
    commitSettingsPatch(get, set, {
      onboardingDismissed: true,
      ...(defaultInstanceId
        ? { defaultProviderInstanceId: defaultInstanceId }
        : {}),
    }),

  // Requests the desktop host to open the writable local log directory.
  openLogDir: async () => {
    try {
      await openLocalLogDir();
    } catch {
      appToast.errorKey("errors.openLogDirFailed");
    }
  },
}));
