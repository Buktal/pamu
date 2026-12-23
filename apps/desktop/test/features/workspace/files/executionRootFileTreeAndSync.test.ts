/**
 * TDD tests verifying ExecutionRoot isolation for the headless file-tree controller,
 * external directory watcher synchronization, and cross-pane file-tree reveal queue.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceDirectoryListing } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { createFileTreeRevealStore } from "@/features/workspace/file-tree/fileTreeRevealStore";
import { createWorkspaceFileTreeController } from "@/features/workspace/file-tree/workspaceFileTreeController";
import { createExecutionRootTarget } from "@/lib/executionRoot";

afterEach(() => {
  resetTestTransports();
});

describe("ExecutionRoot file tree & external directory sync isolation", () => {
  test("forwards worktreePath on directory loads and discards stale responses when switching worktrees in the same workspace", async () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const wtRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });

    let resolveMainRoot!: (listing: WorkspaceDirectoryListing) => void;
    const calls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      relativeDir: string | null;
    }> = [];
    const recheckedRoots: string[] = [];

    installTestTransports({
      agent: {
        listWorkspaceDirectory: async (params) => {
          calls.push({
            workspaceId: params.workspaceId,
            worktreePath: params.worktreePath,
            relativeDir: params.relativeDir ?? null,
          });
          if (!params.worktreePath) {
            return new Promise<WorkspaceDirectoryListing>((resolve) => {
              resolveMainRoot = resolve;
            });
          }
          return {
            relativeDir: params.relativeDir ?? "",
            entries: [
              {
                relativePath: "wt-only.ts",
                name: "wt-only.ts",
                kind: "file",
                sizeBytes: 12,
                hidden: false,
                ignored: false,
                isSymlink: false,
              },
            ],
            truncated: false,
            maxEntries: 2000,
          };
        },
      },
    });

    const controller = createWorkspaceFileTreeController({
      onRefreshPreviews: (rootKey) => {
        recheckedRoots.push(rootKey);
      },
    });

    const mainBind = controller.getState().bindExecutionRoot(mainRoot);
    await controller.getState().bindExecutionRoot(wtRoot);

    // Late resolution from the main root must be ignored after switching to the worktree.
    resolveMainRoot({
      relativeDir: "",
      entries: [
        {
          relativePath: "main-only.ts",
          name: "main-only.ts",
          kind: "file",
          sizeBytes: 12,
          hidden: false,
          ignored: false,
          isSymlink: false,
        },
      ],
      truncated: false,
      maxEntries: 2000,
    });
    await mainBind;

    expect(calls).toEqual([
      { workspaceId: "ws-1", worktreePath: null, relativeDir: null },
      { workspaceId: "ws-1", worktreePath: "/wt/a/pamu", relativeDir: null },
    ]);
    expect(recheckedRoots).toEqual([]);
    expect(
      controller.getState().tree.childrenByDir[""]?.map((e) => e.relativePath),
    ).toEqual(["wt-only.ts"]);
    expect(controller.getState().tree.rootKey).toBe(wtRoot.rootKey);
  });

  test("scopes fileTreeRevealStore requests by execution rootKey", () => {
    const revealStore = createFileTreeRevealStore();
    const wtRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });
    revealStore.getState().requestReveal(wtRoot, "src/app.ts");
    expect(revealStore.getState().pendingReveal).toMatchObject({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      rootKey: wtRoot.rootKey,
      path: "src/app.ts",
    });
  });
});
