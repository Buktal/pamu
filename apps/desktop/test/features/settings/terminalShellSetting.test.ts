/**
 * Tests for Settings -> General default terminal shell validation, controller lifecycle,
 * optimistic save/rollback via settingsStore, PAMU_TERMINAL_SHELL env override rendering, and i18n parity.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type DesktopSettings,
  MAX_TERMINAL_SHELL_CHARS,
  type TerminalShellInfo,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createToastCapture } from "#test/support/toastCapture";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { getDesktopSettings } from "@/agent/shell";
import { GeneralSettingsSection } from "@/features/settings/general";
import { TerminalShellSettingRowView } from "@/features/settings/general/TerminalShellSettingRow";
import {
  createTerminalShellSettingController,
  type TerminalShellSettingState,
  validateTerminalShellInput,
} from "@/features/settings/general/terminalShellSetting";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import i18n from "@/i18n";
import { appToast, useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

// Installs a per-test ShellTransport harness backed by local settings and shell-info state.
function installTerminalShellTestHarness(options?: {
  initialTerminalShell?: string | null;
  autoDetectedShell?: string;
  envOverride?: string | null;
  pickResult?: string | null;
}) {
  let persisted: DesktopSettings = applySettingsPatch(
    DEFAULT_DESKTOP_SETTINGS,
    { terminalShell: options?.initialTerminalShell ?? null },
  );
  const autoDetectedShell = options?.autoDetectedShell ?? "pwsh";
  const envOverride = options?.envOverride ?? null;
  let pickHandler: () => Promise<string | null> = async () =>
    options?.pickResult ?? null;
  let updateOverride:
    | ((
        patch: Parameters<typeof applySettingsPatch>[1],
      ) => Promise<DesktopSettings>)
    | null = null;

  // Resolves shell-info precedence (envOverride > configuredShell > autoDetectedShell) locally for this test.
  const resolveShellInfo = (): TerminalShellInfo => {
    const configuredShell = persisted.terminalShell;
    if (envOverride) {
      return {
        effectiveShell: envOverride,
        source: "envOverride",
        envOverride,
        configuredShell,
        autoDetectedShell,
      };
    }
    if (configuredShell) {
      return {
        effectiveShell: configuredShell,
        source: "settings",
        envOverride: null,
        configuredShell,
        autoDetectedShell,
      };
    }
    return {
      effectiveShell: autoDetectedShell,
      source: "autoDetected",
      envOverride: null,
      configuredShell: null,
      autoDetectedShell,
    };
  };

  installTestTransports({
    shell: {
      getDesktopSettings: async () => persisted,
      updateDesktopSettings: async (patch) => {
        if (updateOverride) {
          return updateOverride(patch);
        }
        persisted = applySettingsPatch(persisted, patch);
        return persisted;
      },
      getTerminalShellInfo: async () => resolveShellInfo(),
      pickTerminalShell: () => pickHandler(),
    },
  });

  return {
    setPickHandler(handler: () => Promise<string | null>) {
      pickHandler = handler;
    },
    setUpdateOverride(
      handler:
        | ((
            patch: Parameters<typeof applySettingsPatch>[1],
          ) => Promise<DesktopSettings>)
        | null,
    ) {
      updateOverride = handler;
    },
  };
}

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  appToast.dismissAll();
});

describe("validateTerminalShellInput", () => {
  test("normalizes valid paths, trims outer whitespace and matching quotes, and maps blank input to null", () => {
    expect(validateTerminalShellInput("")).toEqual({ ok: true, value: null });
    expect(validateTerminalShellInput("   \t  ")).toEqual({
      ok: true,
      value: null,
    });
    expect(validateTerminalShellInput('  ""  ')).toEqual({
      ok: true,
      value: null,
    });
    expect(validateTerminalShellInput("  pwsh  ")).toEqual({
      ok: true,
      value: "pwsh",
    });
    expect(
      validateTerminalShellInput('  "C:\\Program Files\\Git\\bin\\bash.exe"  '),
    ).toEqual({
      ok: true,
      value: "C:\\Program Files\\Git\\bin\\bash.exe",
    });
    expect(validateTerminalShellInput("'/bin/zsh'")).toEqual({
      ok: true,
      value: "/bin/zsh",
    });
  });

  test("allows exact 1,024-character limit (including multi-byte Unicode) and rejects 1,025 characters", () => {
    const exactAscii = "a".repeat(MAX_TERMINAL_SHELL_CHARS);
    expect(validateTerminalShellInput(exactAscii)).toEqual({
      ok: true,
      value: exactAscii,
    });

    // Multi-byte Unicode scalar values (emoji) count as 1 character each, matching Rust `chars().count()`.
    const exactEmoji = "🐚".repeat(MAX_TERMINAL_SHELL_CHARS);
    expect(validateTerminalShellInput(exactEmoji)).toEqual({
      ok: true,
      value: exactEmoji,
    });

    const overAscii = "a".repeat(MAX_TERMINAL_SHELL_CHARS + 1);
    expect(validateTerminalShellInput(overAscii)).toEqual({
      ok: false,
      reason: "tooLong",
      errorKey: "settings.general.terminalShell.errorTooLong",
    });

    const overEmoji = "🐚".repeat(MAX_TERMINAL_SHELL_CHARS + 1);
    expect(validateTerminalShellInput(overEmoji)).toEqual({
      ok: false,
      reason: "tooLong",
      errorKey: "settings.general.terminalShell.errorTooLong",
    });
  });

  test("rejects NUL, CR, and LF control characters even when surrounded by whitespace", () => {
    for (const invalid of [
      "pwsh\0.exe",
      "pwsh\n",
      "pwsh\r\n",
      "  \n  ",
      "\r",
      "\0",
    ]) {
      expect(validateTerminalShellInput(invalid)).toEqual({
        ok: false,
        reason: "controlChars",
        errorKey: "settings.general.terminalShell.errorControlChars",
      });
    }
  });
});

describe("settingsStore.setTerminalShell optimistic update and rollback", () => {
  test("saves a custom terminal shell, clears back to null, and rolls back cleanly on host failure", async () => {
    const harness = installTerminalShellTestHarness();

    // 1. Save custom terminal shell
    const savedOk = await useSettingsStore
      .getState()
      .setTerminalShell('  "C:\\Program Files\\Git\\bin\\bash.exe"  ');
    expect(savedOk).toBe(true);
    expect(useSettingsStore.getState().settings.terminalShell).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
    expect((await getDesktopSettings()).terminalShell).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );

    // 2. Host failure during optimistic update rolls back to previous saved value and records errorKey
    const toast = createToastCapture();
    try {
      let sawOptimisticValue: string | null | undefined;
      harness.setUpdateOverride(async () => {
        sawOptimisticValue = useSettingsStore.getState().settings.terminalShell;
        throw createCommandFailure("settings_io_error", "disk full");
      });

      const failedOk = await useSettingsStore
        .getState()
        .setTerminalShell("/bin/zsh");
      expect(sawOptimisticValue).toBe("/bin/zsh");
      expect(failedOk).toBe(false);
      expect(useSettingsStore.getState().settings.terminalShell).toBe(
        "C:\\Program Files\\Git\\bin\\bash.exe",
      );
      expect(toast.latestError()).toContain("disk full");
    } finally {
      toast.dispose();
    }

    // 3. Clearing back to automatic platform detection persists null
    harness.setUpdateOverride(null);
    const clearedOk = await useSettingsStore.getState().setTerminalShell(null);
    expect(clearedOk).toBe(true);
    expect(useSettingsStore.getState().settings.terminalShell).toBeNull();
    expect((await getDesktopSettings()).terminalShell).toBeNull();
  });
});

describe("createTerminalShellSettingController", () => {
  // Creates a controller wired directly to the real settingsStore + scoped ShellTransport seam.
  function createWiredController() {
    return createTerminalShellSettingController();
  }

  test("loads auto-detected shell info, saves custom shell, and resets back to auto-detect", async () => {
    installTerminalShellTestHarness({
      autoDetectedShell: "pwsh",
      envOverride: null,
    });
    const controller = createWiredController();
    await controller.refreshInfo();

    expect(controller.getState().info).toEqual({
      effectiveShell: "pwsh",
      source: "autoDetected",
      envOverride: null,
      configuredShell: null,
      autoDetectedShell: "pwsh",
    });

    // Type custom path and save
    controller.setDraft("  /usr/local/bin/zsh  ");
    expect(controller.getState().isDirty).toBe(true);
    const saved = await controller.save();
    expect(saved).toBe(true);
    expect(useSettingsStore.getState().settings.terminalShell).toBe(
      "/usr/local/bin/zsh",
    );
    expect(controller.getState().draft).toBe("/usr/local/bin/zsh");
    expect(controller.getState().isDirty).toBe(false);
    expect(controller.getState().savedNotice).toBe(true);
    expect(controller.getState().errorKey).toBeNull();
    expect(controller.getState().info?.source).toBe("settings");
    expect(controller.getState().info?.effectiveShell).toBe(
      "/usr/local/bin/zsh",
    );

    // Reset back to automatic platform detection
    const reset = await controller.reset();
    expect(reset).toBe(true);
    expect(useSettingsStore.getState().settings.terminalShell).toBeNull();
    expect(controller.getState().draft).toBe("");
    expect(controller.getState().info?.source).toBe("autoDetected");
    expect(controller.getState().info?.effectiveShell).toBe("pwsh");
  });

  test("picks executable via native picker (selected path saves cleanly; canceled null is a no-op)", async () => {
    const harness = installTerminalShellTestHarness({
      initialTerminalShell: "pwsh",
    });
    useSettingsStore.setState({
      settings: await getDesktopSettings(),
    });
    const controller = createWiredController();
    controller.syncSaved("pwsh");
    await controller.refreshInfo();

    // Canceled picker leaves draft and saved shell untouched
    harness.setPickHandler(async () => null);
    const canceled = await controller.browse();
    expect(canceled).toBe(false);
    expect(useSettingsStore.getState().settings.terminalShell).toBe("pwsh");
    expect(controller.getState().draft).toBe("pwsh");

    // Selected path updates draft, saves, and refreshes shell info
    harness.setPickHandler(async () => "C:\\Program Files\\Git\\bin\\bash.exe");
    const picked = await controller.browse();
    expect(picked).toBe(true);
    expect(useSettingsStore.getState().settings.terminalShell).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
    expect(controller.getState().draft).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
    expect(controller.getState().info?.effectiveShell).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
  });

  test("blocks invalid inputs at client boundary without firing save IPC and preserves saved shell", async () => {
    let saveCalls = 0;
    const harness = installTerminalShellTestHarness({
      initialTerminalShell: "pwsh",
    });
    harness.setUpdateOverride(async (patch) => {
      saveCalls += 1;
      return applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch);
    });
    useSettingsStore.setState({ settings: await getDesktopSettings() });
    const controller = createTerminalShellSettingController();
    controller.syncSaved("pwsh");

    // Over 1,024 chars rejected without IPC write
    controller.setDraft("x".repeat(MAX_TERMINAL_SHELL_CHARS + 1));
    expect(await controller.save()).toBe(false);
    expect(saveCalls).toBe(0);
    expect(controller.getState().errorKey).toBe(
      "settings.general.terminalShell.errorTooLong",
    );

    // Control character rejected without IPC write
    controller.setDraft("pwsh\n--login");
    expect(await controller.save()).toBe(false);
    expect(saveCalls).toBe(0);
    expect(controller.getState().errorKey).toBe(
      "settings.general.terminalShell.errorControlChars",
    );

    // Editing clears previous validation error
    controller.setDraft("pwsh");
    expect(controller.getState().errorKey).toBeNull();
  });

  test("rolls back saved setting and surfaces inline save error when host persistence rejects", async () => {
    const harness = installTerminalShellTestHarness({
      initialTerminalShell: "pwsh",
    });
    useSettingsStore.setState({ settings: await getDesktopSettings() });
    harness.setUpdateOverride(async () => {
      throw createCommandFailure("settings_io_error", "EACCES");
    });

    const controller = createWiredController();
    controller.syncSaved("pwsh");
    controller.setDraft("/bin/fish");

    const ok = await controller.save();
    expect(ok).toBe(false);
    expect(useSettingsStore.getState().settings.terminalShell).toBe("pwsh");
    expect(controller.getState().errorKey).toBe(
      "settings.general.terminalShell.errorSaveFailed",
    );
    expect(controller.getState().savedNotice).toBe(false);
    // Preserves the user's draft so they can fix or retry.
    expect(controller.getState().draft).toBe("/bin/fish");
  });

  test("reports active PAMU_TERMINAL_SHELL environment override honestly even when a custom setting is saved", async () => {
    installTerminalShellTestHarness({
      autoDetectedShell: "pwsh",
      envOverride: "C:\\Env\\git-bash.exe",
    });
    const controller = createWiredController();
    await controller.refreshInfo();

    expect(controller.getState().info).toEqual({
      effectiveShell: "C:\\Env\\git-bash.exe",
      source: "envOverride",
      envOverride: "C:\\Env\\git-bash.exe",
      configuredShell: null,
      autoDetectedShell: "pwsh",
    });

    controller.setDraft("/bin/zsh");
    expect(await controller.save()).toBe(true);
    // Saved setting persists, while env override remains reported as active effective shell.
    expect(useSettingsStore.getState().settings.terminalShell).toBe("/bin/zsh");
    expect(controller.getState().info?.source).toBe("envOverride");
    expect(controller.getState().info?.envOverride).toBe(
      "C:\\Env\\git-bash.exe",
    );
    expect(controller.getState().info?.configuredShell).toBe("/bin/zsh");
  });
});

describe("TerminalShellSettingRowView, SettingsView, SettingsSidebar, and bilingual i18n", () => {
  // Renders a React element wrapped in I18nextProvider at the requested locale.
  async function renderInLocale(
    locale: "zh-CN" | "en-US",
    node: ReturnType<typeof createElement>,
  ): Promise<string> {
    await i18n.changeLanguage(locale);
    return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
  }

  // Builds a baseline TerminalShellSettingState for deterministic view tests.
  function makeViewState(
    overrides: Partial<TerminalShellSettingState> = {},
  ): TerminalShellSettingState {
    return {
      draft: "",
      savedValue: null,
      isDirty: false,
      saving: false,
      picking: false,
      loadingInfo: false,
      info: {
        effectiveShell: "pwsh",
        source: "autoDetected",
        envOverride: null,
        configuredShell: null,
        autoDetectedShell: "pwsh",
      },
      errorKey: null,
      savedNotice: false,
      ...overrides,
    };
  }

  test("renders single dropdown, PAMU_TERMINAL_SHELL override notice, and inline errors in zh-CN and en-US", async () => {
    const noopAsync = async () => false;

    // 1. Auto-detected state in zh-CN
    const zhAuto = await renderInLocale(
      "zh-CN",
      createElement(TerminalShellSettingRowView, {
        state: makeViewState(),
        platform: "windows",
        onSelectAuto: noopAsync,
        onSelectShell: noopAsync,
        onBrowse: noopAsync,
      }),
    );
    expect(zhAuto).toContain("默认终端");
    expect(zhAuto).toContain("自动检测");
    expect(zhAuto).toContain("terminal-shell-preset-trigger");
    expect(zhAuto).not.toContain("terminal-shell-input");
    expect(zhAuto).toContain("terminal-shell-browse");
    expect(zhAuto).toContain("选择路径");
    expect(zhAuto).not.toContain("terminal-shell-env-override-notice");
    expect(zhAuto).not.toContain("terminal-shell-error");

    // 2. Active PAMU_TERMINAL_SHELL env override notice in en-US
    const enOverride = await renderInLocale(
      "en-US",
      createElement(TerminalShellSettingRowView, {
        state: makeViewState({
          draft: "/bin/zsh",
          savedValue: "/bin/zsh",
          info: {
            effectiveShell: "/opt/env/fish",
            source: "envOverride",
            envOverride: "/opt/env/fish",
            configuredShell: "/bin/zsh",
            autoDetectedShell: "/bin/bash",
          },
        }),
        platform: "macos",
        onSelectAuto: noopAsync,
        onSelectShell: noopAsync,
        onBrowse: noopAsync,
      }),
    );
    expect(enOverride).toContain("terminal-shell-env-override-notice");
    expect(enOverride).toContain("PAMU_TERMINAL_SHELL");
    expect(enOverride).toContain("/opt/env/fish");
    expect(enOverride).toContain("Default terminal");
    expect(enOverride).toContain("terminal-shell-browse");
    expect(enOverride).toContain("Browse");

    // 3. Inline error banner rendering
    const zhError = await renderInLocale(
      "zh-CN",
      createElement(TerminalShellSettingRowView, {
        state: makeViewState({
          draft: "x".repeat(MAX_TERMINAL_SHELL_CHARS + 1),
          isDirty: true,
          errorKey: "settings.general.terminalShell.errorTooLong",
        }),
        platform: "windows",
        onSelectAuto: noopAsync,
        onSelectShell: noopAsync,
        onBrowse: noopAsync,
      }),
    );
    expect(zhError).toContain("terminal-shell-error");
    expect(zhError).toContain(String(MAX_TERMINAL_SHELL_CHARS));

    // 4. Saved confirmation notice
    const enSaved = await renderInLocale(
      "en-US",
      createElement(TerminalShellSettingRowView, {
        state: makeViewState({
          draft: "/bin/zsh",
          savedValue: "/bin/zsh",
          savedNotice: true,
        }),
        platform: "macos",
        onSelectAuto: noopAsync,
        onSelectShell: noopAsync,
        onBrowse: noopAsync,
      }),
    );
    expect(enSaved).toContain("terminal-shell-saved-notice");
  });

  test("mounts TerminalShellSettingRow inside GeneralSettingsSection and matches terminal/shell keywords in SettingsSidebar", async () => {
    const settingsMarkup = await renderInLocale(
      "zh-CN",
      createElement(GeneralSettingsSection),
    );
    expect(settingsMarkup).toContain("settings-terminal-shell-row");
    expect(settingsMarkup).toContain("terminal-shell-preset-trigger");
    expect(settingsMarkup).not.toContain("terminal-shell-input");
    expect(settingsMarkup).toContain("terminal-shell-browse");

    await i18n.changeLanguage("en-US");
    expect(
      filterSettingsNavItems("terminal", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toContain("general");
    expect(
      filterSettingsNavItems("shell", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toContain("general");

    await i18n.changeLanguage("zh-CN");
    expect(
      filterSettingsNavItems("终端", (key) => i18n.t(key)).map(
        (item) => item.id,
      ),
    ).toContain("general");
  });

  test("provides complete zh-CN and en-US translations under settings.general.terminalShell", () => {
    const requiredKeys = [
      "label",
      "description",
      "presetAuto",
      "browseAction",
      "envOverrideTitle",
      "envOverrideDescription",
      "savedNotice",
      "errorTooLong",
      "errorControlChars",
      "errorSaveFailed",
    ] as const;

    const zhBundle = (
      i18n.getResourceBundle("zh-CN", "translation") as {
        settings?: {
          general?: { terminalShell?: Record<string, string> };
        };
      }
    ).settings?.general?.terminalShell;
    const enBundle = (
      i18n.getResourceBundle("en-US", "translation") as {
        settings?: {
          general?: { terminalShell?: Record<string, string> };
        };
      }
    ).settings?.general?.terminalShell;

    expect(zhBundle).toBeDefined();
    expect(enBundle).toBeDefined();
    for (const key of requiredKeys) {
      expect(zhBundle?.[key]?.trim().length).toBeGreaterThan(0);
      expect(enBundle?.[key]?.trim().length).toBeGreaterThan(0);
      expect(zhBundle?.[key]).not.toContain("线程");
    }
  });
});
