/**
 * Behavior tests for the desktop shell command entry in `shell.ts`.
 * The destructured pass-through host commands are covered at the desktop adapter seam; this file
 * only verifies that `openExternalUrl` enforces the protocol allowlist before delegating.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MAX_PREVIOUS_WORKTREE_DIRS } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import { openExternalUrl } from "@/agent/shell";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
});

describe("shell entry URL validation", () => {
  test("rejects unsupported protocols before delegating and forwards allowed URLs verbatim", async () => {
    const forwarded: string[] = [];
    installTestTransports({
      shell: {
        openExternalUrl: async (url) => {
          forwarded.push(url);
        },
      },
    });

    let caught: unknown = null;
    try {
      await openExternalUrl("javascript:alert(1)");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(CommandFailure);
    expect((caught as CommandFailure).code).toBe("invalid_external_url");
    expect((caught as CommandFailure).message).toBe(
      "Unsupported external URL protocol",
    );
    expect(forwarded).toEqual([]);

    await openExternalUrl("https://github.com/Buktal/pamu");
    expect(forwarded).toEqual(["https://github.com/Buktal/pamu"]);
  });
});

describe("applySettingsPatch worktreesDirectory", () => {
  test("archives previous custom worktree directories, deduplicates active root, and enforces the 16-entry bound", () => {
    let settings = applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, {
      worktreesDirectory: "D:\\Worktrees\\root-0",
    });
    expect(settings.worktreesDirectory).toBe("D:\\Worktrees\\root-0");
    expect(settings.previousWorktreesDirectories).toEqual([]);

    // Switching across more than MAX_PREVIOUS_WORKTREE_DIRS retains only the most recent 16 entries.
    for (let i = 1; i <= MAX_PREVIOUS_WORKTREE_DIRS + 3; i += 1) {
      settings = applySettingsPatch(settings, {
        worktreesDirectory: `D:\\Worktrees\\root-${i}`,
      });
    }
    expect(settings.worktreesDirectory).toBe(
      `D:\\Worktrees\\root-${MAX_PREVIOUS_WORKTREE_DIRS + 3}`,
    );
    expect(settings.previousWorktreesDirectories).toHaveLength(
      MAX_PREVIOUS_WORKTREE_DIRS,
    );
    expect(settings.previousWorktreesDirectories[0]).toBe(
      "D:\\Worktrees\\root-3",
    );

    // Switching back to an archived root removes it from `previousWorktreesDirectories` and records the prior active root.
    const previousActive = settings.worktreesDirectory;
    expect(previousActive).not.toBeNull();
    settings = applySettingsPatch(settings, {
      worktreesDirectory: "d:/worktrees/root-4/",
    });
    expect(settings.worktreesDirectory).toBe("d:/worktrees/root-4/");
    expect(settings.previousWorktreesDirectories).not.toContain(
      "D:\\Worktrees\\root-4",
    );
    expect(
      settings.previousWorktreesDirectories[
        settings.previousWorktreesDirectories.length - 1
      ],
    ).toBe(previousActive as string);

    // Resetting back to default (null) archives the previously active custom directory.
    settings = applySettingsPatch(settings, { worktreesDirectory: null });
    expect(settings.worktreesDirectory).toBeNull();
    expect(
      settings.previousWorktreesDirectories[
        settings.previousWorktreesDirectories.length - 1
      ],
    ).toBe("d:/worktrees/root-4/");
  });
});
