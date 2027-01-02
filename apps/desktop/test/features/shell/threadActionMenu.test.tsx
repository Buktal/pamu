/**
 * Unit and SSR parity tests for the single-source thread action menu, pure path/archive helpers,
 * Undo-backed archiving toast, and TitleBar integration.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type { Thread } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  resetAppStateForTests,
  startShellLifecycleForTests,
} from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import { installTestTransports } from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/Overlays";
import {
  archiveThreadWithUndoToast,
  isThreadArchiveBlocked,
  resolveActiveLogFilePath,
  resolveRevealInFileManagerKey,
  resolveThreadExecutionPath,
  ThreadActionMenuItems,
  type ThreadMenuPrimitives,
} from "@/features/shell/thread-menu";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import i18n from "@/i18n";

// Creates a minimal Thread fixture for thread action menu tests.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-menu-1",
    workspaceId: "ws-1",
    workspace: "D:\\Repos\\pamu",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    title: "Refactor thread menu",
    isTitleLocked: false,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: "orange",
    instanceDeleted: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Lightweight SSR primitives exposing disabled/variant/testid attributes without Base UI portals.
const SSR_MENU_PRIMITIVES: ThreadMenuPrimitives = {
  Group: ({ children }) => <div data-role="group">{children}</div>,
  Item: ({ children, variant, disabled, title, "data-testid": testId }) => (
    <div
      data-role="item"
      data-testid={testId}
      data-variant={variant ?? "default"}
      data-disabled={disabled ? "true" : "false"}
      title={title}
    >
      {children}
    </div>
  ),
  Separator: () => <hr data-role="separator" />,
  Sub: ({ children }) => <div data-role="sub">{children}</div>,
  SubTrigger: ({ children, disabled, "data-testid": testId }) => (
    <div
      data-role="sub-trigger"
      data-testid={testId}
      data-disabled={disabled ? "true" : "false"}
    >
      {children}
    </div>
  ),
  SubContent: ({ children, "data-testid": testId }) => (
    <div data-role="sub-content" data-testid={testId}>
      {children}
    </div>
  ),
};

let previousLanguage = "zh-CN";

beforeEach(async () => {
  previousLanguage = i18n.language;
  await i18n.changeLanguage("zh-CN");
});

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage(previousLanguage);
});

describe("threadMenuActions helpers", () => {
  test("blocks archiving only while running or awaiting approval", () => {
    expect(isThreadArchiveBlocked("running")).toBe(true);
    expect(isThreadArchiveBlocked("pending-approval")).toBe(true);
    expect(isThreadArchiveBlocked("idle")).toBe(false);
    expect(isThreadArchiveBlocked("unread-complete")).toBe(false);
    expect(isThreadArchiveBlocked("unread-failed")).toBe(false);
  });

  test("resolves execution path across main root, worktree root, and monorepo subdir", () => {
    expect(resolveThreadExecutionPath(makeThread())).toBe("D:\\Repos\\pamu");
    expect(
      resolveThreadExecutionPath(
        makeThread({
          workspace: "D:\\Repos\\pamu",
          worktreePath: "D:\\Worktrees\\wt-1",
        }),
      ),
    ).toBe("D:\\Worktrees\\wt-1");
    expect(
      resolveThreadExecutionPath(
        makeThread({
          workspace: "D:\\Worktrees\\wt-1\\apps\\desktop",
          worktreePath: "D:\\Worktrees\\wt-1",
        }),
      ),
    ).toBe("D:\\Worktrees\\wt-1\\apps\\desktop");
  });

  test("joins host log directories with pamu.log across separators and rejects blank input", () => {
    expect(resolveActiveLogFilePath("D:\\Logs\\pamu")).toBe(
      "D:\\Logs\\pamu\\pamu.log",
    );
    expect(resolveActiveLogFilePath("/tmp/pamu-logs/")).toBe(
      "/tmp/pamu-logs/pamu.log",
    );
    expect(resolveActiveLogFilePath("   ")).toBeNull();
    expect(resolveActiveLogFilePath(null)).toBeNull();
  });

  test("maps file-manager reveal label key by platform", () => {
    expect(resolveRevealInFileManagerKey("windows")).toBe(
      "sidebar.revealInExplorer",
    );
    expect(resolveRevealInFileManagerKey("macos")).toBe(
      "sidebar.revealInFinder",
    );
    expect(resolveRevealInFileManagerKey("linux")).toBe(
      "sidebar.openInFileManager",
    );
  });

  test("emits Undo toast after archiving and restores the thread when clicked", async () => {
    startShellLifecycleForTests();
    const toastCapture = createToastCapture();
    const thread = makeThread({ id: "t-archive-undo" });
    const restoredIds: string[] = [];

    installTestTransports({
      agent: {
        archiveThread: async () => ({ ...thread, archivedAt: 5_000 }),
        restoreThread: async (id) => {
          restoredIds.push(id);
          return { ...thread, archivedAt: null };
        },
      },
    });

    try {
      const archived = await archiveThreadWithUndoToast(thread);
      expect(archived?.archivedAt).toBe(5_000);
      expect(toastCapture.toasts).toHaveLength(1);
      const toast = toastCapture.toasts[0];
      expect(toast?.description).toBe("对话已归档");
      expect(toast?.data?.action?.label).toBe("撤销");

      toast?.data?.action?.onClick();
      await Promise.resolve();
      await Promise.resolve();
      expect(restoredIds).toEqual(["t-archive-undo"]);
    } finally {
      toastCapture.dispose();
    }
  });
});

describe("ThreadActionMenuItems & TitleBar integration", () => {
  test("renders unified lifecycle, path/log/id, export, feedback, and delete groups with OS label", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread()}
          liveStatus="idle"
          platform="macos"
          isGitRepo
          logFilePath="/Users/dev/Library/Logs/pamu/pamu.log"
          hostActionsAvailable
          workspaceAvailable
          onTogglePin={async () => {}}
          onBeginRename={() => {}}
          onFork={async () => {}}
          onArchive={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onExport={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );

    for (const id of [
      "thread-menu-pin",
      "thread-menu-rename",
      "sidebar-fork-submenu-trigger",
      "thread-menu-archive",
      "thread-menu-reveal-dir",
      "thread-menu-copy-dir",
      "thread-menu-copy-log",
      "thread-menu-copy-id",
      "thread-menu-export-sub",
      "export-format-markdown",
      "export-format-json",
      "thread-menu-report-bug",
      "thread-menu-delete",
    ]) {
      expect(html).toContain(`data-testid="${id}"`);
    }
    expect(html).toContain("在访达中显示");
    expect(html).toContain(
      'data-testid="thread-menu-delete" data-variant="destructive"',
    );
  });

  test("disables Archive while running and swaps lifecycle group to Restore when archived", () => {
    const runningHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread()}
          liveStatus="running"
          platform="windows"
          onArchive={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(runningHtml).toContain(
      'data-testid="thread-menu-archive" data-variant="default" data-disabled="true"',
    );
    expect(runningHtml).toContain("在文件资源管理器中显示");

    const archivedHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread({ archivedAt: 9_000 })}
          liveStatus="idle"
          platform="linux"
          onRestore={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(archivedHtml).toContain('data-testid="thread-menu-restore"');
    expect(archivedHtml).not.toContain('data-testid="thread-menu-archive"');
    expect(archivedHtml).toContain("在文件管理器中显示");
  });

  test("TitleBar renders title-adjacent ··· trigger, permanent Chat/Trace switch, and hides chat Search in Trace mode", () => {
    const thread = makeThread();
    const chatHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TitleBar
            threadChrome={{
              title: "Active chat",
              workspaceId: "ws-1",
              workspaceName: "pamu",
              workspacePath: "D:\\Repos\\pamu",
              gitBranch: "main",
              isRecovering: false,
              stageMode: "chat",
              onStageModeChange: () => {},
              searchOpen: false,
              onToggleSearch: () => {},
              threadMenu: {
                thread,
                liveStatus: "idle",
                platform: "windows",
                logFilePath: "D:\\Logs\\pamu.log",
                hostActionsAvailable: true,
                workspaceAvailable: true,
                onRename: async () => true,
                onTogglePin: async () => {},
                onArchive: async () => {},
                onRevealDirectory: () => {},
                onCopyDirectoryPath: () => {},
                onCopyLogPath: () => {},
                onCopyThreadId: () => {},
                onViewTrace: () => {},
                onExport: () => {},
                onReportBug: () => {},
                onRequestDelete: () => {},
              },
            }}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(chatHtml).toContain('data-testid="titlebar-thread-actions-trigger"');
    expect(chatHtml).toContain('data-testid="titlebar-thread-mode-switch"');
    expect(chatHtml).toContain("在对话内搜索");
    expect(chatHtml).not.toContain('data-testid="titlebar-thread-export"');

    const traceHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>
          <TitleBar
            threadChrome={{
              title: "Active chat",
              workspaceId: "ws-1",
              workspaceName: "pamu",
              workspacePath: "D:\\Repos\\pamu",
              gitBranch: "main",
              isRecovering: false,
              stageMode: "trace",
              onStageModeChange: () => {},
              searchOpen: false,
              onToggleSearch: () => {},
            }}
          />
        </TooltipProvider>
      </I18nextProvider>,
    );
    expect(traceHtml).toContain('data-testid="titlebar-thread-mode-switch"');
    expect(traceHtml).not.toContain("在对话内搜索");

    const menuHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={thread}
          liveStatus="idle"
          platform="windows"
          onViewTrace={() => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(menuHtml).toContain('data-testid="thread-menu-view-trace"');
    expect(menuHtml).toContain("查看调用轨迹");
  });

  test("renders worktree management, git branch switching submenu, and Trace external session entries", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread({ nativeSessionId: "ext-session-99" })}
          liveStatus="idle"
          platform="macos"
          isGitRepo
          hostActionsAvailable
          workspaceAvailable
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onManageWorktrees={() => {}}
          gitBranchMenu={{
            currentBranch: "feat/trace-header",
            branches: [
              { name: "feat/trace-header", isCurrent: true },
              { name: "main", isCurrent: false },
            ],
            onSelectBranch: () => {},
            onCreateBranch: () => {},
          }}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onCopyExternalSession={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="thread-menu-manage-worktrees"');
    expect(html).toContain('data-testid="thread-menu-switch-branch-sub"');
    expect(html).toContain(
      'data-testid="thread-menu-branch-feat/trace-header"',
    );
    expect(html).toContain('data-testid="thread-menu-branch-main"');
    expect(html).toContain('data-testid="thread-menu-create-branch"');
    expect(html).toContain('data-testid="thread-menu-copy-external-session"');
  });

  test("renders carry-uncommitted-changes fork option in submenu strictly when execution root is dirty", async () => {
    const cleanHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread()}
          liveStatus="idle"
          platform="windows"
          isGitRepo
          canCarryUncommittedChanges={false}
          onFork={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(cleanHtml).toContain('data-testid="sidebar-fork-new-worktree"');
    expect(cleanHtml).not.toContain(
      'data-testid="sidebar-fork-new-worktree-carry"',
    );

    const dirtyZhHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread()}
          liveStatus="idle"
          platform="windows"
          isGitRepo
          canCarryUncommittedChanges
          onFork={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(dirtyZhHtml).toContain(
      'data-testid="sidebar-fork-new-worktree-carry"',
    );
    expect(dirtyZhHtml).toContain("在新工作副本中分叉（携带未提交改动）");

    await i18n.changeLanguage("en-US");
    const dirtyEnHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ThreadActionMenuItems
          primitives={SSR_MENU_PRIMITIVES}
          thread={makeThread()}
          liveStatus="idle"
          platform="windows"
          isGitRepo
          canCarryUncommittedChanges
          onFork={async () => {}}
          onRevealDirectory={() => {}}
          onCopyDirectoryPath={() => {}}
          onCopyLogPath={() => {}}
          onCopyThreadId={() => {}}
          onReportBug={() => {}}
          onRequestDelete={() => {}}
        />
      </I18nextProvider>,
    );
    expect(dirtyEnHtml).toContain(
      'data-testid="sidebar-fork-new-worktree-carry"',
    );
    expect(dirtyEnHtml).toContain(
      "Fork into a new worktree copy (carry uncommitted changes)",
    );
  });
});
