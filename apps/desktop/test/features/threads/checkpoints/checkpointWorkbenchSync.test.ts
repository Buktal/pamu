/** Acceptance for checkpoint-driven preview, Git, and tree refresh scoped to execution roots. */
import { afterEach, expect, test } from "bun:test";
import type { GitStatusSnapshot, WorkspaceFilePreview } from "@pamu/contracts";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import { useWorkspaceFilePreviewStore } from "@/features/workspace/file-preview";
import { workspaceFileSyncStore } from "@/features/workspace/file-preview/workspaceFileSync";
import { workspaceGitStore } from "@/features/workspace/git/workspaceGitStore";
import {
  resolvePreviewRootKeyForExecutionRoot,
  syncWorkbenchAfterCheckpointMutation,
} from "@/features/workspace/pane/checkpointWorkbenchSync";
import { createExecutionRootTarget } from "@/lib/executionRoot";

afterEach(() => {
  resetAppStateForTests();
  useWorkspaceFilePreviewStore.getState().closeWorkspaceTabs("ws-1");
  workspaceGitStore.getState().reset();
  workspaceFileSyncStore.setState({ tree: null, refresh: null });
});

function textPreview(
  relativePath: string,
  content: string,
): WorkspaceFilePreview {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: content.length,
    lineCount: 1,
    truncated: false,
    limitBytes: 8_388_608,
    extension: "ts",
    contentSha256: `sha256-${relativePath}-${content.length}`,
    modifiedUnixMs: 1_700_000_000_000,
    editable: true,
  };
}

function gitSnapshot(
  workspaceId: string,
  executionRootKey: string,
  paths: string[],
): GitStatusSnapshot {
  return {
    workspaceId,
    worktreePath: null,
    executionRootKey,
    summary: {
      available: true,
      reason: null,
      repoRoot: executionRootKey,
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc123",
      upstreamBranch: null,
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: paths.length > 0,
      unstagedCount: paths.length,
      stagedCount: 0,
      conflictedCount: 0,
      totalAdditions: 0,
      totalDeletions: 0,
      userName: "Pamu",
      userEmail: "pamu@local",
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
    },
    unstaged: paths.map((path) => ({
      path,
      workspaceRelativePath: path,
      originalPath: null,
      kind: "modified",
      additions: 1,
      deletions: 0,
      isBinary: false,
      staged: false,
      conflicted: false,
      untracked: false,
    })),
    staged: [],
  };
}

test("checkpoint mutations reload affected previews, retain skipped tabs, and refresh Git and tree", async () => {
  const target = createExecutionRootTarget({
    workspaceId: "ws-1",
    workspacePath: "/repo/pamu",
  });
  const disk = new Map<string, WorkspaceFilePreview>(
    ["changed.ts", "deleted.ts", "skipped.ts"].map((path) => [
      `src/${path}`,
      textPreview(`src/${path}`, "after turn"),
    ]),
  );
  const reads: string[] = [];
  let gitReads = 0;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async ({ relativePath }) => {
        reads.push(relativePath);
        const preview = disk.get(relativePath);
        if (!preview)
          throw new CommandFailure({
            code: "workspace_entry_not_found",
            errorId: "ERR-NF",
            message: "File no longer exists",
          });
        return preview;
      },
      getGitStatus: async () => {
        gitReads += 1;
        return gitSnapshot(
          "ws-1",
          target.executionRootKey,
          gitReads === 1 ? ["src/changed.ts"] : [],
        );
      },
    },
  });
  for (const relativePath of disk.keys())
    await useWorkspaceFilePreviewStore
      .getState()
      .openFileTab({ ...target, relativePath });
  useWorkspaceFilePreviewStore
    .getState()
    .setTabViewMode(target.rootKey, "src/changed.ts", "source");
  useWorkspaceFilePreviewStore
    .getState()
    .toggleTabWrapLines(target.rootKey, "src/changed.ts");
  await workspaceGitStore.getState().bindExecutionRoot(target);
  disk.set("src/changed.ts", textPreview("src/changed.ts", "before turn"));
  disk.delete("src/deleted.ts");
  await syncWorkbenchAfterCheckpointMutation({
    executionRoot: target.executionRootKey,
    affectedPaths: ["src/changed.ts", "src/deleted.ts"],
  });
  const tabs =
    useWorkspaceFilePreviewStore.getState().byRoot[target.rootKey].tabs;
  expect(
    tabs.find((tab) => tab.relativePath === "src/changed.ts"),
  ).toMatchObject({
    viewMode: "source",
    wrapLines: true,
    status: { kind: "ready", preview: { content: "before turn" } },
  });
  const deleted = tabs.find((tab) => tab.relativePath === "src/deleted.ts");
  expect(deleted?.status.kind).toBe("error");
  if (deleted?.status.kind === "error")
    expect(deleted.status.error).toContain("ERR-NF");
  expect(
    tabs.find((tab) => tab.relativePath === "src/skipped.ts"),
  ).toMatchObject({
    status: { kind: "ready", preview: { content: "after turn" } },
  });
  expect(reads.filter((path) => path === "src/skipped.ts")).toHaveLength(1);
  expect(gitReads).toBe(2);
  expect(workspaceGitStore.getState().status?.unstaged).toEqual([]);
  expect(workspaceFileSyncStore.getState().refresh).toMatchObject({
    rootKey: target.rootKey,
    relativeDirs: ["src"],
    refreshPreviews: false,
  });
});

test("checkpoint mutations leave sibling execution-root previews and Git state intact", async () => {
  const main = createExecutionRootTarget({
    workspaceId: "ws-1",
    workspacePath: "D:\\Repo\\Pamu",
  });
  const worktree = createExecutionRootTarget({
    workspaceId: "ws-1",
    worktreePath: "D:\\Worktrees\\Pamu",
  });
  const reads: Array<string | null> = [];
  let gitReads = 0;
  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async (request) => {
        reads.push(request.worktreePath ?? null);
        return textPreview(
          request.relativePath,
          request.worktreePath ?? "main",
        );
      },
      getGitStatus: async () => {
        gitReads += 1;
        return {
          ...gitSnapshot("ws-1", worktree.executionRootKey, []),
          worktreePath: worktree.worktreePath,
        };
      },
    },
  });
  await useWorkspaceFilePreviewStore
    .getState()
    .openFileTab({ ...main, relativePath: "same.ts" });
  await useWorkspaceFilePreviewStore
    .getState()
    .openFileTab({ ...worktree, relativePath: "same.ts" });
  expect(
    resolvePreviewRootKeyForExecutionRoot(
      useWorkspaceFilePreviewStore.getState().byRoot,
      "d:/repo/pamu",
    ),
  ).toBe(main.rootKey);
  await workspaceGitStore.getState().bindExecutionRoot(worktree);
  await syncWorkbenchAfterCheckpointMutation({
    executionRoot: main.executionRootKey,
    affectedPaths: ["same.ts"],
    refreshFileTree: false,
  });
  expect(reads).toEqual([null, worktree.worktreePath, null]);
  expect(gitReads).toBe(1);
  expect(workspaceGitStore.getState().rootKey).toBe(worktree.rootKey);
  expect(
    useWorkspaceFilePreviewStore.getState().byRoot[worktree.rootKey].tabs[0]
      .status,
  ).toMatchObject({
    kind: "ready",
    preview: { content: worktree.worktreePath },
  });
});
