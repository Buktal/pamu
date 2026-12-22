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
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
  getWorktreesDirectoryInfo,
  pickWorkspaceDirectory,
} from "@/agent/shell";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { GeneralSettingsSection } from "@/features/settings/SettingsView";
import { WorktreesDirectorySettingRowView } from "@/features/settings/WorktreesDirectorySettingRow";
import {
  createWorktreesDirectorySettingController,
  validateWorktreesDirectoryInput,
  type WorktreesDirectorySettingState,
} from "@/features/settings/worktreesDirectorySetting";
import i18n from "@/i18n";
import { appToast, useSettingsStore } from "@/state";

// Installs a per-test ShellTransport harness backed by local settings and worktree directory info state.
function installWorktreesDirectoryTestHarness(options?: {
  initialDirectory?: string | null;
  defaultDirectory?: string;
  pickResult?: string | null;
}) {
  let persisted: DesktopSettings = applySettingsPatch(
    DEFAULT_DESKTOP_SETTINGS,
    { worktreesDirectory: options?.initialDirectory ?? null },
  );
  const defaultDirectory =
    options?.defaultDirectory ??
    "C:\\Users\\dev\\AppData\\Roaming\\Pamu\\worktrees";
  let pickHandler: () => Promise<string | null> = async () =>
    options?.pickResult ?? null;
  let updateOverride:
    | ((
        patch: Parameters<typeof applySettingsPatch>[1],
      ) => Promise<DesktopSettings>)
    | null = null;

  const resolveInfo = (): ManagedWorktreeRootsInfo => ({
    defaultDirectory,
    configuredDirectory: persisted.worktreesDirectory,
    effectiveDirectory: persisted.worktreesDirectory ?? defaultDirectory,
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
  test("loads directory info, browses, validates client-side, saves, resets to default, and rolls back on save failure", async () => {
    const harness = installWorktreesDirectoryTestHarness({
      defaultDirectory: "/home/dev/.pamu/worktrees",
      pickResult: "/Volumes/SSD/pamu-wt",
    });

    const controller = createWorktreesDirectorySettingController({
      getSavedDirectory: () =>
        useSettingsStore.getState().settings.worktreesDirectory,
      saveDirectory: (dir) =>
        useSettingsStore.getState().setWorktreesDirectory(dir),
      getWorktreesDirectoryInfo,
      pickWorktreesDirectory: pickWorkspaceDirectory,
    });

    await controller.refreshInfo();
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/home/dev/.pamu/worktrees",
    );

    // Native browse picks and saves immediately.
    const browsed = await controller.browse();
    expect(browsed).toBe(true);
    expect(controller.getState().savedDirectory).toBe("/Volumes/SSD/pamu-wt");
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/Volumes/SSD/pamu-wt",
    );
    expect(controller.getState().savedNotice).toBe(true);

    // Cancelled picker leaves state intact.
    harness.setPickHandler(async () => null);
    expect(await controller.browse()).toBe(false);
    expect(controller.getState().savedDirectory).toBe("/Volumes/SSD/pamu-wt");

    // Invalid relative path is rejected client-side without touching IPC.
    controller.setDraft("relative/dir");
    expect(controller.getState().isDirty).toBe(true);
    expect(await controller.save()).toBe(false);
    expect(controller.getState().errorKey).toBe(
      "settings.general.worktreesDirectory.errorNotAbsolute",
    );
    expect(controller.getState().savedDirectory).toBe("/Volumes/SSD/pamu-wt");

    // Clearing draft to blank and saving restores default (null).
    controller.setDraft("   ");
    expect(await controller.save()).toBe(true);
    expect(controller.getState().savedDirectory).toBeNull();
    expect(controller.getState().draft).toBe("");
    expect(controller.getState().info?.effectiveDirectory).toBe(
      "/home/dev/.pamu/worktrees",
    );
    expect(controller.getState().info?.previousDirectories).toEqual([
      "/Volumes/SSD/pamu-wt",
    ]);

    // Backend rejection surfaces save-failed inline error.
    harness.setUpdateOverride(async () => {
      throw createCommandFailure("invalid_worktree_directory", "rejected");
    });
    controller.setDraft("/mnt/rejected");
    expect(await controller.save()).toBe(false);
    expect(controller.getState().errorKey).toBe(
      "settings.general.worktreesDirectory.errorSaveFailed",
    );
    expect(controller.getState().savedDirectory).toBeNull();
  });
});

describe("WorktreesDirectorySettingRowView, GeneralSettingsSection, and SettingsSidebar", () => {
  test("renders default/configured status, previous directories hint, and inline validation errors in zh-CN and en-US", async () => {
    const state: WorktreesDirectorySettingState = {
      draft: "D:\\CustomWT",
      savedDirectory: "D:\\CustomWT",
      isDirty: false,
      saving: false,
      picking: false,
      loadingInfo: false,
      info: {
        defaultDirectory: "C:\\Users\\dev\\AppData\\Roaming\\Pamu\\worktrees",
        configuredDirectory: "D:\\CustomWT",
        effectiveDirectory: "D:\\CustomWT",
        previousDirectories: ["E:\\OldWT"],
      },
      errorKey: "settings.general.worktreesDirectory.errorFilesystemRoot",
      savedNotice: false,
    };

    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(WorktreesDirectorySettingRowView, {
        state,
        onDraftChange: () => {},
        onSave: async () => true,
        onBrowse: async () => true,
        onResetToDefault: async () => true,
      }),
    );
    expect(zhHtml).toContain('data-testid="settings-worktrees-directory-row"');
    expect(zhHtml).toContain("D:\\CustomWT");
    expect(zhHtml).toContain('data-testid="worktrees-directory-error"');
    expect(zhHtml).toContain(
      'data-testid="worktrees-directory-previous-notice"',
    );

    const enHtml = await renderInLocale(
      "en-US",
      createElement(WorktreesDirectorySettingRowView, {
        state: { ...state, errorKey: null, savedNotice: true },
        onDraftChange: () => {},
        onSave: async () => true,
        onBrowse: async () => true,
        onResetToDefault: async () => true,
      }),
    );
    expect(enHtml).toContain("Managed worktree directory");
    expect(enHtml).toContain('data-testid="worktrees-directory-saved-notice"');
    expect(enHtml).toContain("D:\\CustomWT");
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
