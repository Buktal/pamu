/**
 * Static-markup component tests for the managed Worktree UI surface:
 * Home Worktree toggle & start-ref/reuse picker, creation progress & 3-way failure recovery stage,
 * Sidebar Worktree indicator & hover card, TitleBar `FolderGit2` badge & info popover,
 * and ThreadComposerArea missing-worktree read-only recovery footer.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  ManagedWorktreeInfo,
  Thread,
  Workspace,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import { HomeHeaderControls } from "@/features/shell/home/HomeHeaderControls";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import { TitleBar } from "@/features/shell/titlebar/TitleBar";
import { deriveThreadActivity } from "@/features/threads/submission/threadActivityModel";
import { ThreadComposerArea } from "@/features/threads/ThreadComposerArea";
import {
  HomeWorktreePickerPanel,
  HomeWorktreeToggle,
} from "@/features/workspace/worktree-creation/HomeWorktreeControls";
import { WorktreeCreationStage } from "@/features/workspace/worktree-creation/WorktreeCreationStage";
import {
  SidebarWorktreeIndicator,
  TitleBarWorkspaceBadge,
  WorktreeHoverCardBody,
  WorktreeInfoPopoverBody,
} from "@/features/workspace/worktree-creation/WorktreeInfoPopover";
import i18n from "@/i18n";

const NOOP = () => {};

// Renders a React element under I18nextProvider and TooltipProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, node),
    ),
  );
}

// Builds a minimal Git workspace fixture.
function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-1",
    path: "/repos/pamu",
    name: "pamu",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1_000,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    autoRunWorktreeSetup: false,
    ...overrides,
  };
}

// Builds a minimal managed worktree fixture.
function makeWorktree(
  overrides: Partial<ManagedWorktreeInfo> = {},
): ManagedWorktreeInfo {
  return {
    workspaceId: "ws-1",
    path: "/data/worktrees/a1b2c3d4/pamu",
    executionPath: "/data/worktrees/a1b2c3d4/pamu",
    executionRootKey: "/data/worktrees/a1b2c3d4/pamu",
    bucket: "a1b2c3d4",
    repoName: "pamu",
    branch: "pamu/a1b2c3d4",
    headOid: "abcdef1234567890",
    mergeBase: "main",
    health: "ready",
    locked: false,
    lockReason: null,
    prunable: false,
    prunableReason: null,
    hasSubmodules: false,
    mergedIntoTarget: false,
    dirty: {
      stagedCount: 1,
      unstagedCount: 2,
      untrackedCount: 0,
      totalCount: 3,
      isDirty: true,
    },
    probePending: false,
    threads: [],
    activeOperationId: null,
    terminalCount: 0,
    ...overrides,
  };
}

// Builds a minimal worktree-bound Thread fixture.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-wt-1",
    workspaceId: "ws-1",
    workspace: "/repos/pamu",
    worktreePath: "/data/worktrees/a1b2c3d4/pamu",
    worktreeBranch: "pamu/a1b2c3d4",
    executionRootAvailable: true,
    provider: {
      provider: "claude",
      instanceId: "claude",
      executablePath: null,
      serverUrl: null,
      providerConfig: null,
    },
    instanceId: "claude",
    instanceDisplayName: "Claude Code",
    instanceAccentColor: null,
    instanceDeleted: false,
    title: "Worktree session",
    isTitleLocked: false,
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

afterEach(async () => {
  await i18n.changeLanguage("zh-CN");
});

describe("HomeWorktreeControls", () => {
  test("renders h-7 Worktree toggle pill and new-worktree start-ref picker with custom branch validation", async () => {
    const toggleHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeWorktreeToggle, {
        checked: false,
        onCheckedChange: NOOP,
      }),
    );
    expect(toggleHtml).toContain('data-testid="home-worktree-toggle"');
    expect(toggleHtml).toContain("h-7");
    expect(toggleHtml).toContain("Worktree");

    const startRefs: WorktreeStartRefsResult = {
      workspaceId: "ws-1",
      isGitRepo: true,
      head: { oid: "abcdef1234567890", shortOid: "abcdef1", branch: "main" },
      localBranches: ["main", "feat/alpha"],
      remoteBranches: ["origin/main"],
    };

    const pickerHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "new",
          startRef: "origin/main",
          branchName: "bad branch name",
        },
        currentBranchLabel: "main",
        startRefs,
        reusableWorktrees: [makeWorktree()],
        loading: false,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );

    expect(pickerHtml).toContain('data-testid="worktree-mode-new"');
    expect(pickerHtml).toContain('data-testid="worktree-mode-existing"');
    expect(pickerHtml).toContain("当前 HEAD（main）");
    expect(pickerHtml).toContain("feat/alpha");
    expect(pickerHtml).toContain("origin/main");
    expect(pickerHtml).toContain('data-testid="worktree-custom-branch-input"');
    expect(pickerHtml).toContain('data-testid="worktree-custom-branch-error"');
    expect(pickerHtml).toContain("不切换主目录分支");
    expect(pickerHtml).toContain("不包含未提交改动");
  });

  test("renders reusable managed worktrees list and empty state in existing mode", async () => {
    const listHtml = await renderInLocale(
      "en-US",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "existing",
          worktreePath: "/data/worktrees/a1b2c3d4/pamu",
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [makeWorktree()],
        loading: false,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(listHtml).toContain("pamu/a1b2c3d4");
    expect(listHtml).toContain("pamu · a1b2c3d4");
    expect(listHtml).toContain("3 changed");

    const emptyHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "existing",
          worktreePath: null,
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [],
        loading: false,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(emptyHtml).toContain("暂无可复用的工作副本");
    expect(emptyHtml).toContain("改为新建工作副本");

    const errorHtml = await renderInLocale(
      "en-US",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "new",
          startRef: null,
          branchName: "",
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [],
        loading: false,
        loadError: "Could not load branches and managed Worktrees.",
        onRetryLoad: NOOP,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(errorHtml).toContain('data-testid="worktree-options-load-error"');
    expect(errorHtml).toContain(
      "Could not load branches and managed Worktrees.",
    );
    expect(errorHtml).toContain("Retry");
  });

  test("shows Worktree toggle and in-place picker only on local Git workspaces, hiding on plain folders", async () => {
    const fakeInstance = {
      instance: {
        id: "claude",
        providerKind: "claude" as const,
        displayName: "Claude Code",
        enabled: true,
        accentColor: "blue" as const,
        executablePath: null,
        serverUrl: null,
        providerConfig: null,
        envVars: [],
        lastPermissionMode: "read_only" as const,
        lastModelId: null,
        lastReasoningEffort: null,
        order: 0,
      },
      meta: {
        id: "claude" as const,
        shortNameKey: "providers.claudeShort" as const,
        nameKey: "providers.claudeName" as const,
      },
      readiness: { kind: "ready" as const },
      capabilities: {
        supportsImages: true,
        supportsFiles: true,
        supportsModels: true,
        supportsReasoningEffort: false,
        supportsSlashCommands: false,
      },
    } as never;

    const gitWorkspace = makeWorkspace({ isGitRepo: true, available: true });
    const gitOffHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeHeaderControls, {
        workspaces: [gitWorkspace],
        activeWorkspace: gitWorkspace,
        workspaceMissing: false,
        hostActionsAvailable: true,
        activeInstance: fakeInstance,
        activeShortName: "Claude",
        needsSetup: false,
        noticeVisible: false,
        noticeText: "",
        worktreeSelection: { enabled: false },
        onChangeWorktreeSelection: NOOP,
        onSelectWorkspace: NOOP,
        onOpenWorkspacePicker: NOOP,
        onRelocateWorkspace: NOOP,
        onOpenProviderSettings: NOOP,
      }),
    );
    expect(gitOffHtml).toContain('data-testid="home-worktree-toggle"');
    expect(gitOffHtml).not.toContain('data-testid="home-worktree-picker"');

    const gitOnHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeHeaderControls, {
        workspaces: [gitWorkspace],
        activeWorkspace: gitWorkspace,
        workspaceMissing: false,
        hostActionsAvailable: true,
        activeInstance: fakeInstance,
        activeShortName: "Claude",
        needsSetup: false,
        noticeVisible: false,
        noticeText: "",
        worktreeSelection: {
          enabled: true,
          mode: "new",
          startRef: null,
          branchName: "",
        },
        onChangeWorktreeSelection: NOOP,
        onSelectWorkspace: NOOP,
        onOpenWorkspacePicker: NOOP,
        onRelocateWorkspace: NOOP,
        onOpenProviderSettings: NOOP,
      }),
    );
    expect(gitOnHtml).toContain('data-testid="home-worktree-toggle"');
    expect(gitOnHtml).toContain('data-testid="home-worktree-picker"');

    const plainFolder = makeWorkspace({
      id: "ws-plain",
      isGitRepo: false,
      gitBranch: null,
    });
    const plainHtml = await renderInLocale(
      "zh-CN",
      createElement(HomeHeaderControls, {
        workspaces: [plainFolder],
        activeWorkspace: plainFolder,
        workspaceMissing: false,
        hostActionsAvailable: true,
        activeInstance: fakeInstance,
        activeShortName: "Claude",
        needsSetup: false,
        noticeVisible: false,
        noticeText: "",
        worktreeSelection: { enabled: false },
        onChangeWorktreeSelection: NOOP,
        onSelectWorkspace: NOOP,
        onOpenWorkspacePicker: NOOP,
        onRelocateWorkspace: NOOP,
        onOpenProviderSettings: NOOP,
      }),
    );
    expect(plainHtml).not.toContain('data-testid="home-worktree-toggle"');
    expect(plainHtml).not.toContain('data-testid="home-worktree-picker"');
  });
});

describe("WorktreeCreationStage", () => {
  test("renders creating phase with prompt bubble, metadata, and cancel button", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(WorktreeCreationStage, {
        creation: {
          operationId: "op-1",
          workspace: makeWorkspace(),
          startRef: "main",
          branchName: "feat/demo",
          promptText: "Implement worktree UI",
          richDraft: null,
          hasDraft: true,
          execution: {
            instanceId: "claude",
            permissionMode: "read_only",
            modelId: null,
            reasoningEffort: null,
          },
          phase: "creating",
          output: "Preparing worktree...\n",
          resolvedBranchName: "feat/demo",
          errorMessage: null,
          errorId: null,
          failureCode: null,
          cancelling: false,
        },
        busyAction: false,
        onCancel: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );

    expect(html).toContain('data-testid="worktree-creation-stage"');
    expect(html).toContain("Implement worktree UI");
    expect(html).toContain("正在创建工作副本（Worktree）");
    expect(html).toContain('data-testid="worktree-creation-cancel"');
    expect(html).toContain("取消创建");
  });

  test("keeps Cancel button enabled during active creation even when busyAction is true, disabling only while cancelling", async () => {
    const activeCreation = {
      operationId: "op-active",
      workspace: makeWorkspace(),
      startRef: "main",
      branchName: "feat/cancel-me",
      promptText: "Run long checkout",
      richDraft: null,
      hasDraft: true,
      execution: {
        instanceId: "claude",
        permissionMode: "read_only" as const,
        modelId: null,
        reasoningEffort: null,
      },
      phase: "creating" as const,
      output: "",
      resolvedBranchName: "feat/cancel-me",
      errorMessage: null,
      errorId: null,
      failureCode: null,
      cancelling: false,
    };

    const enabledHtml = await renderInLocale(
      "en-US",
      createElement(WorktreeCreationStage, {
        creation: activeCreation,
        busyAction: true,
        onCancel: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );
    const enabledButtonTag =
      enabledHtml.match(
        /<button[^>]*data-testid="worktree-creation-cancel"[^>]*>/,
      )?.[0] ?? "";
    expect(enabledButtonTag).not.toBe("");
    expect(enabledButtonTag).not.toContain(' disabled=""');
    expect(enabledButtonTag).not.toContain("data-disabled");

    const cancellingHtml = await renderInLocale(
      "en-US",
      createElement(WorktreeCreationStage, {
        creation: { ...activeCreation, cancelling: true },
        busyAction: true,
        onCancel: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );
    const cancellingButtonTag =
      cancellingHtml.match(
        /<button[^>]*data-testid="worktree-creation-cancel"[^>]*>/,
      )?.[0] ?? "";
    expect(cancellingButtonTag).toContain(' disabled=""');
  });

  test("renders failed phase with localized error, Pamu Error ID, and all 3 recovery actions", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(WorktreeCreationStage, {
        creation: {
          operationId: "op-2",
          workspace: makeWorkspace(),
          startRef: "main",
          branchName: null,
          promptText: "Keep my prompt",
          richDraft: null,
          hasDraft: true,
          execution: {
            instanceId: "claude",
            permissionMode: "read_only",
            modelId: null,
            reasoningEffort: null,
          },
          phase: "failed",
          output: "fatal: branch already exists\n",
          resolvedBranchName: null,
          errorMessage:
            "目标分支名已存在或与现有分支命名空间冲突，请更换分支名。",
          errorId: "ERR-WT-009",
          failureCode: "worktree_branch_already_exists",
          cancelling: false,
        },
        busyAction: false,
        onCancel: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );

    expect(html).toContain("创建工作副本失败");
    expect(html).toContain("ERR-WT-009");
    expect(html).toContain('data-testid="worktree-creation-retry"');
    expect(html).toContain("重试");
    expect(html).toContain('data-testid="worktree-creation-continue-main"');
    expect(html).toContain("不使用 Worktree，在主目录继续");
    expect(html).toContain('data-testid="worktree-creation-discard"');
    expect(html).toContain("放弃并恢复草稿");
  });

  test("renders running_setup phase with skip-wait and cancel-setup controls", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(WorktreeCreationStage, {
        creation: {
          operationId: "op-setup",
          workspace: makeWorkspace(),
          startRef: "main",
          branchName: "feat/setup",
          promptText: "Run setup",
          richDraft: null,
          hasDraft: true,
          execution: {
            instanceId: "claude",
            permissionMode: "read_only",
            modelId: null,
            reasoningEffort: null,
          },
          phase: "running_setup",
          output: "",
          resolvedBranchName: "feat/setup",
          errorMessage: null,
          errorId: null,
          failureCode: null,
          cancelling: false,
          activeSetupTerminalId: "term-setup-1",
          cancellingSetup: false,
        },
        busyAction: true,
        onCancel: NOOP,
        onCancelSetup: NOOP,
        onSkipSetupWait: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );

    expect(html).toContain('data-testid="worktree-setup-skip-wait"');
    expect(html).toContain('data-testid="worktree-setup-cancel"');
  });
});

describe("Sidebar & TitleBar Worktree indicators and popovers", () => {
  test("renders restrained SidebarWorktreeIndicator icon and full hover card body", async () => {
    const wtThread = makeThread();
    const iconHtml = await renderInLocale(
      "zh-CN",
      createElement(SidebarWorktreeIndicator, { thread: wtThread }),
    );
    expect(iconHtml).toContain('data-testid="sidebar-worktree-indicator"');
    // Narrow sidebar row must NOT stuff truncated path text next to the icon.
    expect(iconHtml).not.toContain("/data/worktrees/a1b2c3d4/pamu");

    const hoverHtml = await renderInLocale(
      "zh-CN",
      createElement(WorktreeHoverCardBody, { thread: wtThread }),
    );
    expect(hoverHtml).toContain("pamu · a1b2c3d4");
    expect(hoverHtml).toContain("pamu/a1b2c3d4");
    expect(hoverHtml).toContain("/data/worktrees/a1b2c3d4/pamu");

    const wtRowHtml = await renderInLocale(
      "zh-CN",
      createElement(SidebarThreadRow, {
        thread: wtThread,
        isSelected: false,
        locale: "zh-CN",
        onSelect: NOOP,
        onRename: async () => true,
        onTogglePin: async () => {},
        onArchive: async () => {},
        onRequestDelete: NOOP,
      }),
    );
    expect(wtRowHtml).toContain('data-testid="sidebar-worktree-indicator"');

    const mainRowHtml = await renderInLocale(
      "zh-CN",
      createElement(SidebarThreadRow, {
        thread: makeThread({ worktreePath: null, worktreeBranch: null }),
        isSelected: false,
        locale: "zh-CN",
        onSelect: NOOP,
        onRename: async () => true,
        onTogglePin: async () => {},
        onArchive: async () => {},
        onRequestDelete: NOOP,
      }),
    );
    expect(mainRowHtml).not.toContain(
      'data-testid="sidebar-worktree-indicator"',
    );
  });

  test("renders TitleBar Folder vs FolderGit2 workspace badge and popover actions", async () => {
    const mainHtml = await renderInLocale(
      "zh-CN",
      createElement(TitleBarWorkspaceBadge, {
        workspaceId: "ws-1",
        workspaceName: "pamu",
        executionPath: "/repos/pamu",
        worktreePath: null,
        gitBranch: "main",
        available: true,
        isGitRepo: true,
        hostActionsAvailable: true,
      }),
    );
    expect(mainHtml).toContain('data-testid="titlebar-workspace-badge"');
    expect(mainHtml).toContain('data-worktree="false"');

    const wtHtml = await renderInLocale(
      "zh-CN",
      createElement(TitleBar, {
        threadChrome: {
          title: "Feature thread",
          workspaceId: "ws-1",
          workspaceName: "pamu",
          workspacePath: "/data/worktrees/a1b2c3d4/pamu",
          worktreePath: "/data/worktrees/a1b2c3d4/pamu",
          executionRootAvailable: true,
          isGitRepo: true,
          gitBranch: "pamu/a1b2c3d4",
          isRecovering: false,
          searchOpen: false,
          onToggleSearch: NOOP,
        },
      }),
    );
    expect(wtHtml).toContain('data-testid="titlebar-workspace-badge"');
    expect(wtHtml).toContain('data-worktree="true"');

    const popoverHtml = await renderInLocale(
      "en-US",
      createElement(WorktreeInfoPopoverBody, {
        workspaceId: "ws-1",
        workspaceName: "pamu",
        executionPath: "/data/worktrees/a1b2c3d4/pamu",
        worktreePath: "/data/worktrees/a1b2c3d4/pamu",
        gitBranch: "pamu/a1b2c3d4",
        available: true,
        isGitRepo: true,
        hostActionsAvailable: true,
        copied: false,
        onCopyPath: NOOP,
        onRevealPath: NOOP,
        onManageWorktrees: NOOP,
      }),
    );
    expect(popoverHtml).toContain("Worktree copy");
    expect(popoverHtml).toContain("pamu · a1b2c3d4");
    expect(popoverHtml).toContain("/data/worktrees/a1b2c3d4/pamu");
    expect(popoverHtml).toContain("pamu/a1b2c3d4");
    expect(popoverHtml).toContain('data-testid="worktree-popover-copy"');
    expect(popoverHtml).toContain('data-testid="worktree-popover-reveal"');
    expect(popoverHtml).toContain('data-testid="worktree-popover-manage"');
    expect(popoverHtml).toContain("Manage Worktrees…");
  });
});

describe("ThreadComposerArea missing-worktree read-only recovery", () => {
  test("renders inline rebuild error and hides rebuild button when no preserved branch exists", async () => {
    const missingWithBranch = makeThread({
      executionRootAvailable: false,
      worktreeBranch: "pamu/a1b2c3d4",
    });
    const activity = deriveThreadActivity({
      isArchived: false,
      isInstanceDeleted: false,
      activeTurn: null,
      hasPendingInteraction: false,
      hasPendingRecovery: false,
      workspaceMissing: false,
      worktreeMissing: true,
      exitSettling: false,
      isSubmitting: false,
      isConfirmingRecovery: false,
      isInterrupting: false,
      latestTurnId: null,
      retriedFailedTurnId: null,
      hasSubmitContent: false,
      attachmentsCanSubmit: true,
    });
    const errorHtml = await renderInLocale(
      "zh-CN",
      createElement(ThreadComposerArea, {
        thread: missingWithBranch,
        workspace: {
          path: missingWithBranch.worktreePath,
          id: "ws-1",
          worktreePath: missingWithBranch.worktreePath,
        },
        provider: { label: "Claude Code" },
        activity,
        draftState: {
          draft: "",
          truncated: false,
          sendError: null,
          onChange: NOOP,
          onDismissTruncated: NOOP,
          onDismissSendError: NOOP,
        },
        execution: {
          exitSettling: false,
          isSubmitting: false,
          permissionModeUpdating: false,
          onPermissionModeChange: NOOP,
          onInterrupt: NOOP,
          onSend: NOOP,
        },
        lifecycle: {
          canRestoreArchived: false,
          isRestoringArchive: false,
          onRestoreArchived: NOOP,
          canRebuildWorktree: true,
          isRebuildingWorktree: false,
          rebuildWorktreeError:
            "该会话记录的本地分支已不存在。\nPamu 错误编号：ERR-WT-404",
          onRebuildWorktree: NOOP,
        },
      }),
    );
    expect(errorHtml).toContain(
      'data-testid="missing-worktree-composer-readonly"',
    );
    expect(errorHtml).toContain(
      'data-testid="missing-worktree-composer-rebuild"',
    );
    expect(errorHtml).toContain("从分支重建工作副本");
    expect(errorHtml).toContain('data-testid="rebuild-worktree-error"');
    expect(errorHtml).toContain("ERR-WT-404");

    const missingNoBranch = makeThread({
      executionRootAvailable: false,
      worktreeBranch: null,
    });
    const noBranchHtml = await renderInLocale(
      "en-US",
      createElement(ThreadComposerArea, {
        thread: missingNoBranch,
        workspace: {
          path: missingNoBranch.worktreePath,
          id: "ws-1",
          worktreePath: missingNoBranch.worktreePath,
        },
        provider: { label: "Claude Code" },
        activity,
        draftState: {
          draft: "",
          truncated: false,
          sendError: null,
          onChange: NOOP,
          onDismissTruncated: NOOP,
          onDismissSendError: NOOP,
        },
        execution: {
          exitSettling: false,
          isSubmitting: false,
          permissionModeUpdating: false,
          onPermissionModeChange: NOOP,
          onInterrupt: NOOP,
          onSend: NOOP,
        },
        lifecycle: {
          canRestoreArchived: false,
          isRestoringArchive: false,
          onRestoreArchived: NOOP,
          canRebuildWorktree: false,
          isRebuildingWorktree: false,
          onRebuildWorktree: NOOP,
        },
      }),
    );
    expect(noBranchHtml).toContain(
      'data-testid="missing-worktree-composer-readonly"',
    );
    expect(noBranchHtml).not.toContain(
      'data-testid="missing-worktree-composer-rebuild"',
    );
  });

  test("renders read-only ThreadComposerArea footer with export and rebuild action when worktree is missing", async () => {
    const missingThread = makeThread({
      executionRootAvailable: false,
      worktreeBranch: "pamu/a1b2c3d4",
    });
    const activity = deriveThreadActivity({
      isArchived: false,
      isInstanceDeleted: false,
      activeTurn: null,
      hasPendingInteraction: false,
      hasPendingRecovery: false,
      workspaceMissing: false,
      worktreeMissing: true,
      exitSettling: false,
      isSubmitting: false,
      isConfirmingRecovery: false,
      isInterrupting: false,
      latestTurnId: null,
      retriedFailedTurnId: null,
      hasSubmitContent: false,
      attachmentsCanSubmit: true,
    });

    const html = await renderInLocale(
      "zh-CN",
      createElement(ThreadComposerArea, {
        thread: missingThread,
        workspace: {
          path: missingThread.worktreePath,
          id: "ws-1",
          worktreePath: missingThread.worktreePath,
        },
        provider: { label: "Claude Code" },
        activity,
        draftState: {
          draft: "",
          truncated: false,
          sendError: null,
          onChange: NOOP,
          onDismissTruncated: NOOP,
          onDismissSendError: NOOP,
        },
        execution: {
          exitSettling: false,
          isSubmitting: false,
          permissionModeUpdating: false,
          onPermissionModeChange: NOOP,
          onInterrupt: NOOP,
          onSend: NOOP,
        },
        lifecycle: {
          canRestoreArchived: false,
          isRestoringArchive: false,
          onRestoreArchived: NOOP,
          canRebuildWorktree: true,
          isRebuildingWorktree: false,
          onRebuildWorktree: NOOP,
        },
      }),
    );

    expect(html).toContain('data-testid="missing-worktree-composer-readonly"');
    expect(html).toContain('data-testid="missing-worktree-composer-export"');
    expect(html).toContain('data-testid="missing-worktree-composer-rebuild"');
    expect(html).toContain("从分支重建工作副本");
  });

  test("renders PR / MR checkout tab in HomeWorktreePickerPanel and PR progress badge in WorktreeCreationStage", async () => {
    const defaultPickerHtml = await renderInLocale(
      "en-US",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "new",
          startRef: null,
          branchName: "",
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [],
        loading: false,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(defaultPickerHtml).not.toContain('data-testid="worktree-mode-pr"');

    const prInvalidHtml = await renderInLocale(
      "en-US",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "pr",
          prReference: "invalid-ref",
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [],
        loading: false,
        allowPullRequestCheckout: true,
        onCheckoutPrNow: NOOP,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(prInvalidHtml).toContain('data-testid="worktree-mode-pr"');
    expect(prInvalidHtml).toContain(
      'data-testid="worktree-pr-reference-input"',
    );
    expect(prInvalidHtml).not.toContain(
      'data-testid="worktree-pr-reference-error"',
    );
    expect(prInvalidHtml).toContain('data-testid="worktree-pr-checkout-now"');

    const prEmptyHtml = await renderInLocale(
      "en-US",
      createElement(HomeWorktreePickerPanel, {
        selection: {
          enabled: true,
          mode: "pr",
          prReference: "   ",
        },
        currentBranchLabel: "main",
        startRefs: null,
        reusableWorktrees: [],
        loading: false,
        allowPullRequestCheckout: true,
        onCheckoutPrNow: NOOP,
        onChangeSelection: NOOP,
        onClose: NOOP,
      }),
    );
    expect(prEmptyHtml).toMatch(
      /data-testid="worktree-pr-checkout-now"[^>]*disabled=""|disabled=""[^>]*data-testid="worktree-pr-checkout-now"/,
    );

    const stageHtml = await renderInLocale(
      "en-US",
      createElement(WorktreeCreationStage, {
        creation: {
          operationId: "op-pr-1",
          workspace: makeWorkspace(),
          startRef: null,
          branchName: null,
          prReference: "!45",
          promptText: "",
          richDraft: null,
          hasDraft: false,
          execution: {
            instanceId: "claude",
            permissionMode: "read_only",
            modelId: null,
            reasoningEffort: null,
          },
          phase: "creating",
          output: "",
          resolvedBranchName: null,
          errorMessage: null,
          errorId: null,
          failureCode: null,
          cancelling: false,
        },
        busyAction: false,
        onCancel: NOOP,
        onRetry: NOOP,
        onContinueMain: NOOP,
        onDiscardDraft: NOOP,
      }),
    );
    expect(stageHtml).toContain("Fetching &amp; checking out PR / MR worktree");
    expect(stageHtml).toContain('data-testid="worktree-creation-pr-ref"');
    expect(stageHtml).toContain("PR / MR: !45");
  });
});
