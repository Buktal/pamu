/**
 * Static-markup unit tests for `EmptyThreadOverview`.
 * Verifies the calm welcome renders only the folder + agent pill, truncates long paths while keeping
 * the full path in `title`, and omits engineering details (executable path, external chat ID, drawers).
 */

import { describe, expect, test } from "bun:test";
import type { Thread } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { EmptyThreadOverview } from "@/features/threads/EmptyThreadOverview";
import i18n from "@/i18n";

const LONG_WORKSPACE_PATH =
  "C:\\Users\\dev\\Projects\\very-long-organization-name\\deeply\\nested\\sub-directory\\workspace-folder";
const LONG_EXECUTABLE_PATH =
  "C:\\Program Files\\Vendor\\deeply\\nested\\runtime\\bin\\claude-code.exe";

function makeThread(executablePath: string | null = null): Thread {
  return {
    id: "thread-empty-1",
    workspaceId: "ws-1",
    workspace: LONG_WORKSPACE_PATH,
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      executablePath,
      serverUrl: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "New Chat",
    isTitleLocked: false,
    nativeSessionId: "native-session-xyz",
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "ask",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

function render(thread: Thread): string {
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(EmptyThreadOverview, {
        thread,
        providerLabel: "Claude Code",
      }),
    ),
  );
}

describe("EmptyThreadOverview", () => {
  test("renders a calm welcome with a truncated folder path and agent pill", () => {
    const html = render(makeThread(null));

    expect(html).toContain(i18n.t("thread.bindingHeading"));
    expect(html).toContain('data-testid="empty-thread-binding-pill"');
    expect(html).toContain("truncate");
    expect(html).toContain(`title="${LONG_WORKSPACE_PATH}"`);
    expect(html).toContain("…");
    expect(html).toContain("workspace-folder");
    expect(html).toContain("Claude Code");
  });

  test("omits executable path, external chat ID, and collapsible drawers", () => {
    const html = render(makeThread(LONG_EXECUTABLE_PATH));

    expect(html).not.toContain("claude-code.exe");
    expect(html).not.toContain("native-session-xyz");
    expect(html).not.toContain("aria-expanded");
    expect(html).not.toContain("<button");
  });
});
