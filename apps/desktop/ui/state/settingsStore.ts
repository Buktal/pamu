/**
 * Dedicated Zustand store owning persisted desktop settings mirror, host metadata,
 * startup hydration, optimistic settings commits with rollback, live system-theme watching,
 * and Provider instance CRUD actions. Delegates error banners to `noticeStore`.
 */

import type {
  CreateProviderInstanceInput,
  DesktopSettings,
  DesktopSettingsPatch,
  HostInfo,
  LanguagePreference,
  PermissionMode,
  ProviderInstanceConfig,
  ThemePreference,
  UpdateProviderInstanceInput,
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
import { useNoticeStore } from "./noticeStore";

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

// Applies a settings patch optimistically, persists via IPC, and restores prior state on error.
async function commitSettingsPatch(
  get: () => SettingsStoreState,
  set: (partial: Partial<SettingsStoreState>) => void,
  patch: DesktopSettingsPatch,
): Promise<boolean> {
  const previous = get().settings;
  const optimistic = applySettingsPatch(previous, patch);
  applyThemePreference(optimistic.theme);
  set({ settings: optimistic });
  useNoticeStore.getState().dismissError();

  try {
    const saved = await updateDesktopSettings(patch);
    applyThemePreference(saved.theme);
    set({ settings: saved });
    return true;
  } catch {
    applyThemePreference(previous.theme);
    set({ settings: previous });
    useNoticeStore.getState().setErrorKey("errors.saveSettingsFailed");
    return false;
  }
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
      useNoticeStore.getState().dismissError();
    } catch {
      applyThemePreference(DEFAULT_DESKTOP_SETTINGS.theme);
      set({ hydrated: true });
      useNoticeStore.getState().setErrorKey("errors.loadSettingsFailed");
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
    useNoticeStore.getState().dismissError();

    try {
      const saved = await setHostDefaultProviderInstance(normalized);
      set({ settings: saved });
      return true;
    } catch (error) {
      set({ settings: previous });
      useNoticeStore
        .getState()
        .setErrorFromUnknown(error, "errors.saveSettingsFailed");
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
      useNoticeStore.getState().dismissError();
      return created;
    } catch (error) {
      useNoticeStore
        .getState()
        .setErrorFromUnknown(error, "errors.saveSettingsFailed");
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
      useNoticeStore.getState().dismissError();
      return updated;
    } catch (error) {
      useNoticeStore
        .getState()
        .setErrorFromUnknown(error, "errors.saveSettingsFailed");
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
      useNoticeStore.getState().dismissError();
      return true;
    } catch (error) {
      useNoticeStore
        .getState()
        .setErrorFromUnknown(error, "errors.saveSettingsFailed");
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
      useNoticeStore.getState().setErrorKey("errors.openLogDirFailed");
    }
  },
}));
