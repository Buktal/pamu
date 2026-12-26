/**
 * Tests for Settings -> General managed worktree directory configuration:
 * - Client-side boundary validation mirroring Rust `normalize_and_validate_worktrees_directory`
 * - `useSettingsStore.setWorktreesDirectory` optimistic update, previous-directory archival, and rollback
 * - `createWorktreesDirectorySettingController` browse, save, reset-to-default, invalid block, and rollback
 * - `WorktreesDirectorySettingRowView`, `GeneralSettingsSection`, `SettingsSidebar` search, and bilingual i18n
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  type DesktopSettings,
  MAX_WORKTREE_DIRECTORY_CHARS,
  type ManagedWorktreeRootsInfo,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { GeneralSettingsSection } from "@/features/settings/general";
import { WorktreesDirectorySettingRowView } from "@/features/settings/general/WorktreesDirectorySettingRow";
import {
  createWorktreesDirectorySettingController,
  validateWorktreesDirectoryInput,
  type WorktreesDirectorySettingState,
} from "@/features/settings/general/worktreesDirectorySetting";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import i18n from "@/i18n";
import { appToast, useSettingsStore } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

// Installs a per-test ShellTransport harness backed by local settings and worktree directory info state.
function installWorktreesDirectoryTestHarness(options?: {
  initialDirectory?: string | null;
  defaultBaseDirectory?: string;
  pickResult?: string | null;
}) {
  let persisted: DesktopSettings = applySettingsPatch(
    DEFAULT_DESKTOP_SETTINGS,
    { worktreesDirectory: options?.initialDirectory ?? null },
  );
  const defaultBaseDirectory =
    options?.defaultBaseDirectory ?? "C:\\Users\\dev";
  const defaultDirectory = defaultBaseDirectory.includes("/")
    ? `${defaultBaseDirectory}/.pamu/worktrees`
    : `${defaultBaseDirectory}\\.pamu\\worktrees`;
  const appendSuffix = (base: string) =>
    base.includes("/")
      ? `${base}/.pamu/worktrees`
      : `${base}\\.pamu\\worktrees`;
  let pickHandler: () => Promise<string | null> = async () =>
    options?.pickResult ?? null;
  let updateOverride:
    | ((
        patch: Parameters<typeof applySettingsPatch>[1],
      ) => Promise<DesktopSettings>)
    | null = null;

  const resolveInfo = (): ManagedWorktreeRootsInfo => ({
    defaultBaseDirectory,
    defaultDirectory,
    configuredDirectory: persisted.worktreesDirectory,
    effectiveDirectory: persisted.worktreesDirectory
      ? appendSuffix(persisted.worktreesDirectory)
      : defaultDirectory,
    previousDirectories: [...persisted.previousWorktreesDirectories],
  });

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
      getWorktreesDirectoryInfo: async () => resolveInfo(),
      pickWorkspaceDirectory: () => pickHandler(),
    },
  });

  return {
    getPersisted: () => persisted,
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

// Renders a React node inside I18nextProvider for the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

afterEach(() => {
  resetTestTransports();
  useSettingsStore.setState({ settings: DEFAULT_DESKTOP_SETTINGS });
  appToast.dismissAll();
});

describe("validateWorktreesDirectoryInput", () => {
  test("maps blank/whitespace/empty-quotes to null and normalizes valid POSIX, Windows, and UNC paths", () => {
    expect(validateWorktreesDirectoryInput("")).toEqual({
      ok: true,
      value: null,
    });
    expect(validateWorktreesDirectoryInput("   \t  ")).toEqual({
      ok: true,
      value: null,
    });
    expect(validateWorktreesDirectoryInput('  ""  ')).toEqual({
      ok: true,
      value: null,
    });
    expect(validateWorktreesDirectoryInput("  /mnt/data/worktrees/  ")).toEqual(
      {
        ok: true,
        value: "/mnt/data/worktrees",
      },
    );
    expect(
      validateWorktreesDirectoryInput(' "D:\\Worktrees\\Pamu\\\\" '),
    ).toEqual({
      ok: true,
      value: "D:\\Worktrees\\Pamu",
    });
    expect(
      validateWorktreesDirectoryInput("\\\\fileserver\\share\\pamu-wt\\"),
    ).toEqual({
      ok: true,
      value: "\\\\fileserver\\share\\pamu-wt",
    });
    expect(
      validateWorktreesDirectoryInput("D:\\Work\\.pamu\\worktrees"),
    ).toEqual({
      ok: true,
      value: "D:\\Work",
    });
    expect(
      validateWorktreesDirectoryInput("/mnt/data/.pamu/worktrees/"),
    ).toEqual({
      ok: true,
      value: "/mnt/data",
    });
  });

  test("rejects relative paths, parent traversal, control characters, oversized paths, and filesystem/drive roots", () => {
    expect(validateWorktreesDirectoryInput("relative/worktrees")).toMatchObject(
      { ok: false, reason: "notAbsolute" },
    );
    expect(validateWorktreesDirectoryInput("./worktrees")).toMatchObject({
      ok: false,
      reason: "notAbsolute",
    });
    expect(validateWorktreesDirectoryInput("C:relative")).toMatchObject({
      ok: false,
      reason: "notAbsolute",
    });
    expect(validateWorktreesDirectoryInput("/tmp/../escape")).toMatchObject({
      ok: false,
      reason: "parentTraversal",
    });
    expect(validateWorktreesDirectoryInput("D:\\wt\\..\\other")).toMatchObject({
      ok: false,
      reason: "parentTraversal",
    });
    expect(validateWorktreesDirectoryInput("/tmp/bad\0path")).toMatchObject({
      ok: false,
      reason: "controlChars",
    });
    expect(validateWorktreesDirectoryInput("/tmp/bad\npath")).toMatchObject({
      ok: false,
      reason: "controlChars",
    });
    expect(validateWorktreesDirectoryInput("/")).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });
    expect(validateWorktreesDirectoryInput("C:\\")).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });
    expect(
      validateWorktreesDirectoryInput("C:\\.pamu\\worktrees"),
    ).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });
    expect(validateWorktreesDirectoryInput("/.pamu/worktrees")).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });
    expect(validateWorktreesDirectoryInput("D:/")).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });
    expect(validateWorktreesDirectoryInput("\\\\server\\share")).toMatchObject({
      ok: false,
      reason: "filesystemRoot",
    });

    const tooLong = `/${"a".repeat(MAX_WORKTREE_DIRECTORY_CHARS)}`;
    expect(validateWorktreesDirectoryInput(tooLong)).toMatchObject({
      ok: false,
      reason: "tooLong",
    });
  });
});

describe("settingsStore.setWorktreesDirectory optimistic update and rollback", () => {
  test("saves a custom directory, records previous directory on change, clears back to null, and rolls back on failure", async () => {
    const harness = installWorktreesDirectoryTestHarness();

    const firstOk = await useSettingsStore
      .getState()
      .setWorktreesDirectory("D:\\PamuWorktrees");
    expect(firstOk).toBe(true);
    expect(useSettingsStore.getState().settings.worktreesDirectory).toBe(
      "D:\\PamuWorktrees",
    );

    const secondOk = await useSettingsStore
      .getState()
      .setWorktreesDirectory("E:\\FastWorktrees");
    expect(secondOk).toBe(true);
    expect(useSettingsStore.getState().settings.worktreesDirectory).toBe(
      "E:\\FastWorktrees",
    );
    expect(
      useSettingsStore.getState().settings.previousWorktreesDirectories,
    ).toEqual(["D:\\PamuWorktrees"]);

    harness.setUpdateOverride(async () => {
      throw createCommandFailure(
        "invalid_worktree_directory",
        "symlink points to root",
      );
    });
    const failed = await useSettingsStore
      .getState()
      .setWorktreesDirectory("F:\\BadLink");
    expect(failed).toBe(false);
    expect(useSettingsStore.getState().settings.worktreesDirectory).toBe(
      "E:\\FastWorktrees",
    );

    harness.setUpdateOverride(null);
    const resetOk = await useSettingsStore
      .getState()
      .setWorktreesDirectory(null);
    expect(resetOk).toBe(true);
    expect(useSettingsStore.getState().settings.worktreesDirectory).toBeNull();
  });
});

describe("createWorktreesDirectorySettingController", () => {
  test("loads directory info, stages browse selection until Save, validates client-side, resets to default, and rolls back on failure", async () => {
    const harness = installWorktreesDirectoryTestHarness({
      defaultBaseDirectory: "/home/dev",
      pickResult: "/Volumes/SSD/pamu-wt",
    });

    const controller = createWorktreesDirectorySettingController();

    await controller.refreshInfo();
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/home/dev/.pamu/worktrees",
    );

    // Native browse stages draft without persisting until Save is clicked.
    const browsed = await controller.browse();
    expect(browsed).toBe(true);
    expect(controller.getState().draft).toBe("/Volumes/SSD/pamu-wt");
    expect(controller.getState().isDirty).toBe(true);
    expect(controller.getState().savedValue).toBeNull();

    const committed = await controller.save();
    expect(committed).toBe(true);
    expect(controller.getState().savedValue).toBe("/Volumes/SSD/pamu-wt");
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/Volumes/SSD/pamu-wt/.pamu/worktrees",
    );
    expect(controller.getState().savedNotice).toBe(true);

    // Cancelled picker leaves state intact.
    harness.setPickHandler(async () => null);
    expect(await controller.browse()).toBe(false);
    expect(controller.getState().savedValue).toBe("/Volumes/SSD/pamu-wt");

    // Invalid relative path is rejected client-side without touching IPC.
    controller.setDraft("relative/dir");
    expect(controller.getState().isDirty).toBe(true);
    expect(await controller.save()).toBe(false);
    expect(controller.getState().errorKey).toBe(
      "settings.general.worktreesDirectory.errorNotAbsolute",
    );
    expect(controller.getState().savedValue).toBe("/Volumes/SSD/pamu-wt");

    // Clearing draft to blank and saving restores default (null).
    controller.setDraft("   ");
    expect(await controller.save()).toBe(true);
    expect(controller.getState().savedValue).toBeNull();
    expect(controller.getState().draft).toBe("");
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/home/dev/.pamu/worktrees",
    );
    expect(controller.getState().info?.previousDirectories).toEqual([
      "/Volumes/SSD/pamu-wt",
    ]);

    // Selecting the default base directory while using default (null) stays clean.
    harness.setPickHandler(async () => "/home/dev");
    expect(await controller.browse()).toBe(true);
    expect(controller.getState().draft).toBe("");
    expect(controller.getState().isDirty).toBe(false);
    expect(controller.getState().savedValue).toBeNull();
    harness.setPickHandler(async () => "/home/dev/.pamu/worktrees");
    expect(await controller.browse()).toBe(true);
    expect(controller.getState().draft).toBe("");
    expect(controller.getState().isDirty).toBe(false);

    // Backend rejection surfaces save-failed inline error.
    harness.setUpdateOverride(async () => {
      throw createCommandFailure("invalid_worktree_directory", "rejected");
    });
    controller.setDraft("/mnt/rejected");
    expect(await controller.save()).toBe(false);
    expect(controller.getState().errorKey).toBe(
      "settings.general.worktreesDirectory.errorSaveFailed",
    );
    expect(controller.getState().savedValue).toBeNull();
  });
});

describe("WorktreesDirectorySettingRowView, GeneralSettingsSection, and SettingsSidebar", () => {
  test("renders the read-only base folder picker, fixed suffix copy, and inline validation errors in zh-CN and en-US", async () => {
    const state: WorktreesDirectorySettingState = {
      draft: "D:\\CustomWT",
      savedValue: "D:\\CustomWT",
      isDirty: false,
      saving: false,
      picking: false,
      loadingInfo: false,
      info: {
        defaultBaseDirectory: "C:\\Users\\dev",
        defaultDirectory: "C:\\Users\\dev\\.pamu\\worktrees",
        configuredDirectory: "D:\\CustomWT",
        effectiveDirectory: "D:\\CustomWT\\.pamu\\worktrees",
        previousDirectories: ["E:\\OldWT"],
      },
      errorKey: "settings.general.worktreesDirectory.errorFilesystemRoot",
      savedNotice: false,
    };

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(WorktreesDirectorySettingRowView, {
        state,
        onSave: async () => true,
        onBrowse: async () => true,
        onResetToDefault: async () => true,
      }),
    );
    expect(zhHtml).toContain('data-testid="settings-worktrees-directory-row"');
    expect(zhHtml).toContain("D:\\CustomWT");
    expect(zhHtml).toContain("readOnly");
    expect(zhHtml).toContain(".pamu/worktrees");
    expect(zhHtml).toContain("选择文件夹");
    expect(zhHtml).toContain('data-testid="worktrees-directory-save"');
    expect(zhHtml).toContain('data-testid="worktrees-directory-reset"');
    expect(zhHtml).toContain('data-testid="worktrees-directory-error"');
    expect(zhHtml).not.toContain(
      'data-testid="worktrees-directory-previous-notice"',
    );

    const enHtml = await renderInLocale(
      "en-US",
      createElement(WorktreesDirectorySettingRowView, {
        state: {
          ...state,
          draft: "",
          savedValue: null,
          errorKey: null,
          savedNotice: true,
        },
        onSave: async () => true,
        onBrowse: async () => true,
        onResetToDefault: async () => true,
      }),
    );
    expect(enHtml).toContain("Worktree copy folder");
    expect(enHtml).toContain("C:\\Users\\dev");
    expect(enHtml).toContain(".pamu/worktrees");
    expect(enHtml).toContain("Select folder");
    expect(enHtml).not.toContain('data-testid="worktrees-directory-reset"');
    expect(enHtml).toContain('data-testid="worktrees-directory-saved-notice"');
  });

  test("mounts WorktreesDirectorySettingRow inside GeneralSettingsSection and matches worktree keyword in SettingsSidebar", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(GeneralSettingsSection),
    );
    expect(html).toContain('data-testid="settings-worktrees-directory-row"');

    const matches = filterSettingsNavItems("worktree", (key) => i18n.t(key));
    expect(matches.some((item) => item.id === "general")).toBe(true);
  });
});
