/**
 * Headless state-machine tests for `createCheckpointRestoreDialogStore` covering preview loading
 * with dirty-path collection, `turn` <-> `cumulative` scope switching with stale-response
 * cancellation, conflict overwrite confirmation gating, dismissal locking during submit,
 * workbench sync on success, TOCTOU automatic preview refresh, structured error retention with
 * Pamu Error ID, and inline dual-mode diff loading/caching.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  CheckpointDiffRequest,
  CheckpointDiffResult,
  CheckpointRestorePreview,
  CheckpointRestorePreviewFile,
  PreviewCheckpointRestoreRequest,
  RestoreCheckpointRequest,
  RestoreCheckpointResult,
} from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { CommandFailure } from "@/agent/errors";
import {
  buildInlineDiffCacheKey,
  createCheckpointRestoreDialogStore,
} from "@/features/threads/checkpoints/checkpointRestoreDialogStore";
import { useWorkbenchSyncStore } from "@/state";

afterEach(() => {
  resetTestTransports();
  useWorkbenchSyncStore.setState({ lastCheckpointMutation: null });
});

// Builds a minimal TurnCheckpointSummary fixture for controller tests.
function makeCheckpoint() {
  return {
    turnId: "turn-1",
    status: "ready" as const,
    executionRoot: "/repo/pamu",
    files: [
      {
        path: "src/safe.ts",
        oldPath: null,
        kind: "modified" as const,
        additions: 2,
        deletions: 1,
        isBinary: false,
        beforeBlob: "b1",
        afterBlob: "b2",
      },
    ],
    fileCount: 1,
    additionCount: 2,
    deletionCount: 1,
    filesTruncated: false,
    headChanged: false,
    concurrentSiblingTurn: false,
    errorCode: null,
    errorMessage: null,
    restoredAt: null,
    updatedAt: 1000,
  };
}

// Builds a preview file row with sensible defaults.
function makeFile(
  overrides: Partial<CheckpointRestorePreviewFile>,
): CheckpointRestorePreviewFile {
  return {
    path: "src/safe.ts",
    oldPath: null,
    kind: "modified",
    classification: "safe",
    defaultSelected: true,
    additions: 2,
    deletions: 1,
    isBinary: false,
    reason: null,
    sourceTurnId: "turn-1",
    ...overrides,
  };
}

// Builds a CheckpointRestorePreview response.
function makePreview(
  files: CheckpointRestorePreviewFile[],
  overrides: Partial<CheckpointRestorePreview> = {},
): CheckpointRestorePreview {
  return {
    threadId: "thread-1",
    turnId: "turn-1",
    scope: "turn",
    executionRoot: "/repo/pamu",
    includedTurnIds: ["turn-1"],
    files,
    safeCount: files.filter((f) => f.classification === "safe").length,
    externalModifiedCount: files.filter(
      (f) => f.classification === "external_modified",
    ).length,
    unavailableCount: files.filter((f) => f.classification === "unavailable")
      .length,
    canApply: true,
    blockedReason: null,
    otherActiveThreadCount: 0,
    ...overrides,
  };
}

describe("checkpointRestoreDialogStore async controller", () => {
  test("loads preview with current dirty paths, switches scope cleanly, and drops stale responses", async () => {
    const previewRequests: PreviewCheckpointRestoreRequest[] = [];
    let resolveFirst!: (value: CheckpointRestorePreview) => void;
    let callCount = 0;

    installTestTransports({
      agent: {
        previewCheckpointRestore: (req) => {
          previewRequests.push(req);
          callCount += 1;
          if (callCount === 1) {
            return new Promise<CheckpointRestorePreview>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return Promise.resolve(
            makePreview(
              [
                makeFile({ path: "src/safe.ts", classification: "safe" }),
                makeFile({
                  path: "src/later.ts",
                  classification: "safe",
                  sourceTurnId: "turn-2",
                }),
                makeFile({
                  path: "src/secondary-conflict.ts",
                  classification: "external_modified",
                  defaultSelected: false,
                  reason: "modified_on_disk",
                }),
              ],
              {
                scope: "cumulative",
                includedTurnIds: ["turn-1", "turn-2"],
              },
            ),
          );
        },
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });

    const firstLoad = store.getState().loadPreview();
    expect(store.getState().previewLoading).toBe(true);

    // Switch to cumulative before the first `turn` preview resolves.
    await store.getState().setScope("cumulative");
    expect(store.getState().request?.scope).toBe("cumulative");
    expect(store.getState().preview?.scope).toBe("cumulative");
    expect([...store.getState().selectedPaths]).toEqual([
      "src/safe.ts",
      "src/later.ts",
    ]);

    // Late resolution of first `turn` request must be discarded.
    resolveFirst(
      makePreview([makeFile({ path: "src/stale.ts", classification: "safe" })]),
    );
    await firstLoad;

    expect(store.getState().preview?.scope).toBe("cumulative");
    expect([...store.getState().selectedPaths]).toEqual([
      "src/safe.ts",
      "src/later.ts",
    ]);
    expect(previewRequests).toEqual([
      {
        threadId: "thread-1",
        turnId: "turn-1",
        scope: "turn",
      },
      {
        threadId: "thread-1",
        turnId: "turn-1",
        scope: "cumulative",
      },
    ]);
  });

  test("locks dismissal while submitting, sends allowOverwriteConflicts when conflicts confirmed, and syncs workbench on success", async () => {
    const restoreCalls: RestoreCheckpointRequest[] = [];
    const syncCalls: Array<{
      executionRoot: string;
      affectedPaths: readonly string[];
    }> = [];
    let resolveRestore!: (result: RestoreCheckpointResult) => void;

    const previewData = makePreview([
      makeFile({
        path: "src/renamed.ts",
        oldPath: "src/original.ts",
        kind: "renamed",
        classification: "safe",
      }),
      makeFile({
        path: "src/secondary-conflict.ts",
        classification: "external_modified",
        defaultSelected: false,
        reason: "modified_on_disk",
      }),
    ]);

    const unsubSync = useWorkbenchSyncStore.subscribe((state, prev) => {
      if (
        state.lastCheckpointMutation &&
        state.lastCheckpointMutation !== prev.lastCheckpointMutation
      ) {
        syncCalls.push({
          executionRoot: state.lastCheckpointMutation.executionRoot,
          affectedPaths: state.lastCheckpointMutation.affectedPaths,
        });
      }
    });
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => previewData,
        restoreCheckpoint: (req) => {
          restoreCalls.push(req);
          return new Promise<RestoreCheckpointResult>((resolve) => {
            resolveRestore = resolve;
          });
        },
        getCheckpointDiff: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();

    // Check the unsaved conflict file -> submit blocked until overwrite confirmed.
    store.getState().toggleFileSelection("src/secondary-conflict.ts");
    expect(await store.getState().submitRestore()).toBeNull();
    expect(restoreCalls).toHaveLength(0);

    // Confirm overwrite and submit.
    store.getState().setConfirmOverwriteConflicts(true);
    const submitPromise = store.getState().submitRestore();

    expect(store.getState().submitting).toBe(true);
    expect(store.getState().restoreInProgress).toBe(true);
    // Dismissal must be locked while submitting.
    store.getState().requestClose();
    expect(store.getState().open).toBe(true);

    resolveRestore({
      txId: "tx-1",
      threadId: "thread-1",
      turnId: "turn-1",
      scope: "turn",
      status: "restored",
      restoredPaths: ["src/renamed.ts", "src/secondary-conflict.ts"],
      skippedPaths: [],
      restoredAt: 2000,
    });
    const result = await submitPromise;

    expect(result?.txId).toBe("tx-1");
    expect(store.getState().open).toBe(false);
    expect(store.getState().submitting).toBe(false);
    expect(store.getState().restoreInProgress).toBe(false);
    expect(restoreCalls).toEqual([
      {
        threadId: "thread-1",
        turnId: "turn-1",
        scope: "turn",
        selectedPaths: ["src/renamed.ts", "src/secondary-conflict.ts"],
        allowOverwriteConflicts: true,
      },
    ]);
    expect(syncCalls).toEqual([
      {
        executionRoot: "/repo/pamu",
        affectedPaths: [
          "src/renamed.ts",
          "src/secondary-conflict.ts",
          "src/original.ts",
        ],
      },
    ]);
    unsubSync();
  });

  test("refreshes preview automatically on TOCTOU CheckpointConflictConfirmationRequired and retains modal state on generic failure", async () => {
    let previewCall = 0;
    let restoreCall = 0;
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => {
          previewCall += 1;
          if (previewCall === 1) {
            return makePreview([
              makeFile({ path: "src/app.ts", classification: "safe" }),
            ]);
          }
          return makePreview([
            makeFile({
              path: "src/app.ts",
              classification: "external_modified",
              defaultSelected: false,
              reason: "modified_on_disk",
            }),
          ]);
        },
        restoreCheckpoint: async () => {
          restoreCall += 1;
          if (restoreCall === 1) {
            throw new CommandFailure({
              code: "checkpoint_conflict_confirmation_required",
              errorId: "ERR-TOCTOU-1",
              message: "conflict detected",
            });
          }
          throw new CommandFailure({
            code: "checkpoint_restore_failed",
            errorId: "ERR-IO-42",
            message: "permission denied",
          });
        },
        getCheckpointDiff: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();
    expect(store.getState().selectedPaths.has("src/app.ts")).toBe(true);

    // First submit hits TOCTOU -> auto-refreshes preview, unchecks newly conflicted path, sets toctouRefreshed.
    const toctouRes = await store.getState().submitRestore();
    expect(toctouRes).toBeNull();
    expect(store.getState().open).toBe(true);
    expect(store.getState().toctouRefreshed).toBe(true);
    expect(store.getState().submitError).toBeNull();
    expect(previewCall).toBe(2);
    expect(store.getState().preview?.externalModifiedCount).toBe(1);
    expect(store.getState().selectedPaths.has("src/app.ts")).toBe(false);

    // User opts into overwriting and retries -> hits generic failure with Pamu Error ID while keeping selection intact.
    store.getState().toggleFileSelection("src/app.ts");
    store.getState().setConfirmOverwriteConflicts(true);
    const failRes = await store.getState().submitRestore();
    expect(failRes).toBeNull();
    expect(store.getState().open).toBe(true);
    expect(store.getState().submitError?.errorId).toBe("ERR-IO-42");
    expect(store.getState().selectedPaths.has("src/app.ts")).toBe(true);
    expect(store.getState().confirmOverwriteConflicts).toBe(true);
  });

  test("loads, caches, and switches inline diff modes between restore_preview and turn", async () => {
    const diffCalls: CheckpointDiffRequest[] = [];
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () =>
          makePreview([
            makeFile({ path: "src/app.ts", classification: "safe" }),
          ]),
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => {
          diffCalls.push(req);
          return {
            threadId: req.threadId,
            turnId: req.turnId,
            mode: req.mode,
            path: req.path ?? null,
            diff: `diff for ${req.mode}`,
            truncated: false,
            totalBytes: 16,
          };
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();

    await store.getState().toggleExpandedDiffPath("src/app.ts");
    expect(store.getState().expandedDiffPath).toBe("src/app.ts");
    expect(store.getState().inlineDiffMode).toBe("restore_preview");
    expect(diffCalls).toHaveLength(1);
    expect(diffCalls[0]).toEqual({
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "restore_preview",
      scope: "turn",
      path: "src/app.ts",
    });

    await store.getState().setInlineDiffMode("turn");
    expect(diffCalls).toHaveLength(2);
    expect(diffCalls[1]?.mode).toBe("turn");

    // Switching back to cached mode does not refetch.
    await store.getState().setInlineDiffMode("restore_preview");
    expect(diffCalls).toHaveLength(2);

    // Collapsing toggles off.
    await store.getState().toggleExpandedDiffPath("src/app.ts");
    expect(store.getState().expandedDiffPath).toBeNull();
  });

  test("passes cumulative scope and target turnId when inspecting later-turn file in inline turn diff mode", async () => {
    const diffCalls: CheckpointDiffRequest[] = [];
    installTestTransports({
      agent: {
        previewCheckpointRestore: async (req) =>
          makePreview(
            [
              makeFile({ path: "src/turn1.ts", sourceTurnId: "turn-1" }),
              makeFile({ path: "src/turn2.ts", sourceTurnId: "turn-2" }),
            ],
            {
              scope: req.scope,
              includedTurnIds:
                req.scope === "cumulative" ? ["turn-1", "turn-2"] : ["turn-1"],
            },
          ),
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => {
          diffCalls.push(req);
          return {
            threadId: req.threadId,
            turnId: req.turnId,
            mode: req.mode,
            path: req.path ?? null,
            diff: `cumulative ${req.mode} diff for ${req.path}`,
            truncated: false,
            totalBytes: 32,
          };
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
      scope: "cumulative",
    });
    await store.getState().loadPreview();

    await store.getState().toggleExpandedDiffPath("src/turn2.ts");
    await store.getState().setInlineDiffMode("turn");

    expect(diffCalls).toEqual([
      {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "restore_preview",
        scope: "cumulative",
        path: "src/turn2.ts",
      },
      {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "turn",
        scope: "cumulative",
        path: "src/turn2.ts",
      },
    ]);
    const cacheKey = buildInlineDiffCacheKey(
      "cumulative",
      "turn",
      "src/turn2.ts",
    );
    expect(store.getState().inlineDiffCache[cacheKey]?.diff).toBe(
      "cumulative turn diff for src/turn2.ts",
    );
  });

  test("caps inlineDiffCache at 24 entries and evicts least-recently-used entry after cache hits", async () => {
    const files = Array.from({ length: 26 }, (_, idx) =>
      makeFile({ path: `src/file-${idx}.ts`, classification: "safe" }),
    );
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => makePreview(files),
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => ({
          threadId: req.threadId,
          turnId: req.turnId,
          mode: req.mode,
          path: req.path ?? null,
          diff: `diff:${req.path}`,
          truncated: false,
          totalBytes: 16,
        }),
      },
    });
    const store = createCheckpointRestoreDialogStore();
    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();

    for (let idx = 0; idx < 24; idx += 1) {
      await store.getState().toggleExpandedDiffPath(`src/file-${idx}.ts`);
    }
    expect(Object.keys(store.getState().inlineDiffCache)).toHaveLength(24);

    // Re-open file-0 (cache hit) so file-0 becomes most recently used and file-1 is evicted next.
    await store.getState().toggleExpandedDiffPath("src/file-0.ts");
    await store.getState().toggleExpandedDiffPath("src/file-24.ts");

    const cache = store.getState().inlineDiffCache;
    expect(Object.keys(cache)).toHaveLength(24);
    expect(
      cache[
        buildInlineDiffCacheKey("turn", "restore_preview", "src/file-0.ts")
      ],
    ).toBeDefined();
    expect(
      cache[
        buildInlineDiffCacheKey("turn", "restore_preview", "src/file-1.ts")
      ],
    ).toBeUndefined();
    expect(
      cache[
        buildInlineDiffCacheKey("turn", "restore_preview", "src/file-24.ts")
      ],
    ).toBeDefined();
  });

  test("discards stale submitRestore settlement when dialog is reopened for another thread while in flight", async () => {
    let resolveRestoreA!: (res: RestoreCheckpointResult) => void;
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () =>
          makePreview([
            makeFile({ path: "src/app.ts", classification: "safe" }),
          ]),
        restoreCheckpoint: () =>
          new Promise<RestoreCheckpointResult>((resolve) => {
            resolveRestoreA = resolve;
          }),
        getCheckpointDiff: async () => {
          throw new Error("unused");
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();

    store.getState().openDialog({
      threadId: "thread-a",
      turnId: "turn-a",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/a",
    });
    await store.getState().loadPreview();

    const submitPromise = store.getState().submitRestore();
    expect(store.getState().submitting).toBe(true);

    // Reopen dialog for thread B while thread A's restore is still pending.
    store.getState().openDialog({
      threadId: "thread-b",
      turnId: "turn-b",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/b",
    });
    expect(store.getState().open).toBe(true);
    expect(store.getState().request?.threadId).toBe("thread-b");
    expect(store.getState().submitting).toBe(false);
    // Owned lock stays held until thread A's in-flight disk restore actually settles.
    expect(store.getState().restoreInProgress).toBe(true);

    resolveRestoreA({
      txId: "tx-stale",
      threadId: "thread-a",
      turnId: "turn-a",
      scope: "turn",
      status: "restored",
      restoredPaths: ["src/app.ts"],
      skippedPaths: [],
      restoredAt: 3000,
    });
    const staleResult = await submitPromise;
    expect(staleResult).toBeNull();
    expect(store.getState().restoreInProgress).toBe(false);
    expect(store.getState().open).toBe(true);
    expect(store.getState().request?.threadId).toBe("thread-b");
    expect(store.getState().submitError).toBeNull();
  });

  test("rejects stale in-flight inline diff after cache-hit or binary switch", async () => {
    let resolveSlowDiff!: (res: CheckpointDiffResult) => void;
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () =>
          makePreview([
            makeFile({ path: "src/slow.ts", classification: "safe" }),
            makeFile({
              path: "src/cached.ts",
              classification: "safe",
              isBinary: true,
            }),
          ]),
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: (req) => {
          if (req.path === "src/slow.ts") {
            return new Promise<CheckpointDiffResult>((resolve) => {
              resolveSlowDiff = resolve;
            });
          }
          throw new Error("unexpected diff fetch");
        },
      },
    });
    const store = createCheckpointRestoreDialogStore();
    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();

    const slowPromise = store.getState().toggleExpandedDiffPath("src/slow.ts");
    await store.getState().toggleExpandedDiffPath("src/cached.ts");
    expect(store.getState().inlineDiffLoading).toBe(false);
    expect(store.getState().expandedDiffPath).toBe("src/cached.ts");

    resolveSlowDiff({
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "restore_preview",
      path: "src/slow.ts",
      diff: "stale diff",
      truncated: false,
      totalBytes: 10,
    });
    await slowPromise;
    expect(store.getState().inlineDiffLoading).toBe(false);
    expect(
      store.getState().inlineDiffCache[
        buildInlineDiffCacheKey("turn", "restore_preview", "src/slow.ts")
      ],
    ).toBeUndefined();
  });

  test("round10: clears expandedDiffPath when refreshed row becomes non-selectable and resets inline diff on scope mismatch", async () => {
    let previewCall = 0;
    installTestTransports({
      agent: {
        previewCheckpointRestore: async (req) => {
          previewCall += 1;
          if (previewCall === 1) {
            return makePreview([
              makeFile({ path: "src/app.ts", classification: "safe" }),
            ]);
          }
          if (previewCall === 2) {
            return makePreview([
              makeFile({
                path: "src/app.ts",
                classification: "already_at_baseline",
                defaultSelected: false,
              }),
            ]);
          }
          if (req.scope === "cumulative") {
            throw new CommandFailure({
              code: "checkpoint_restore_failed",
              errorId: "ERR-SCOPE-1",
              message: "scope load failed",
            });
          }
          return makePreview([
            makeFile({ path: "src/other.ts", classification: "safe" }),
          ]);
        },
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => ({
          threadId: req.threadId,
          turnId: req.turnId,
          mode: req.mode,
          path: req.path ?? "",
          diff: "@@ -1 +1 @@\n-a\n+b\n",
          truncated: false,
          totalBytes: 18,
        }),
      },
    });
    const store = createCheckpointRestoreDialogStore();
    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();
    await store.getState().toggleExpandedDiffPath("src/app.ts");
    expect(store.getState().expandedDiffPath).toBe("src/app.ts");

    // Refresh reclassifies expanded file to already_at_baseline -> collapses cleanly.
    await store.getState().loadPreview();
    expect(store.getState().expandedDiffPath).toBeNull();

    // Load a different file with turn scope, expand it, then fail loading cumulative scope.
    await store.getState().loadPreview("turn");
    await store.getState().toggleExpandedDiffPath("src/other.ts");
    expect(store.getState().expandedDiffPath).toBe("src/other.ts");
    await store.getState().loadPreview("cumulative");
    expect(store.getState().preview).toBeNull();
    expect(store.getState().expandedDiffPath).toBeNull();
    expect(store.getState().inlineDiffCache).toEqual({});
    expect(store.getState().inlineDiffOrder).toEqual([]);
    expect(store.getState().inlineDiffError).toBeNull();
  });

  test("round12: evicts oldest inline diff entries once cumulative UTF-8 bytes exceed 16 MiB", async () => {
    const chunk = "a".repeat(6 * 1024 * 1024);
    const files = ["src/one.ts", "src/two.ts", "src/three.ts"].map((path) =>
      makeFile({ path, classification: "safe" }),
    );
    installTestTransports({
      agent: {
        previewCheckpointRestore: async () => makePreview(files),
        restoreCheckpoint: async () => {
          throw new Error("unused");
        },
        getCheckpointDiff: async (req): Promise<CheckpointDiffResult> => ({
          threadId: req.threadId,
          turnId: req.turnId,
          mode: req.mode,
          path: req.path ?? null,
          diff: chunk,
          truncated: false,
          totalBytes: chunk.length,
        }),
      },
    });
    const store = createCheckpointRestoreDialogStore();
    store.getState().openDialog({
      threadId: "thread-1",
      turnId: "turn-1",
      checkpoint: makeCheckpoint(),
      executionRoot: "/repo/pamu",
    });
    await store.getState().loadPreview();

    await store.getState().toggleExpandedDiffPath("src/one.ts");
    await store.getState().toggleExpandedDiffPath("src/two.ts");
    await store.getState().toggleExpandedDiffPath("src/three.ts");

    const cache = store.getState().inlineDiffCache;
    expect(
      cache[buildInlineDiffCacheKey("turn", "restore_preview", "src/one.ts")],
    ).toBeUndefined();
    expect(
      cache[buildInlineDiffCacheKey("turn", "restore_preview", "src/two.ts")],
    ).toBeDefined();
    expect(
      cache[buildInlineDiffCacheKey("turn", "restore_preview", "src/three.ts")],
    ).toBeDefined();
  });

  test("isolates restore locks per normalized executionRoot so sibling workspaces and worktrees do not block each other", () => {
    const store = createCheckpointRestoreDialogStore();

    const alphaToken = store.getState().acquireRestoreLock({
      threadId: "thread-a",
      turnId: "turn-a",
      executionRoot: "/repo/alpha/",
    });
    expect(alphaToken).not.toBeNull();
    // Same root (normalized without trailing slash) must be blocked.
    expect(
      store.getState().acquireRestoreLock({
        threadId: "thread-a2",
        turnId: "turn-a2",
        executionRoot: "/repo/alpha",
      }),
    ).toBeNull();

    // Distinct execution root can acquire concurrently.
    const betaToken = store.getState().acquireRestoreLock({
      threadId: "thread-b",
      turnId: "turn-b",
      executionRoot: "/repo/beta",
    });
    expect(betaToken).not.toBeNull();

    // Windows drive-letter & backslash normalization also matches same root.
    const winToken = store.getState().acquireRestoreLock({
      threadId: "thread-w1",
      turnId: "turn-w1",
      executionRoot: "Z:\\Work\\Proj\\",
    });
    expect(winToken).not.toBeNull();
    expect(
      store.getState().acquireRestoreLock({
        threadId: "thread-w2",
        turnId: "turn-w2",
        executionRoot: "z:/work/proj",
      }),
    ).toBeNull();

    // Releasing alpha keeps beta and win active; releasing all clears restoreInProgress.
    if (alphaToken) store.getState().releaseRestoreLock(alphaToken);
    expect(store.getState().restoreInProgress).toBe(true);
    expect(
      store.getState().acquireRestoreLock({
        threadId: "thread-a3",
        turnId: "turn-a3",
        executionRoot: "/repo/alpha",
      }),
    ).not.toBeNull();

    store.getState().reset();
    expect(store.getState().restoreInProgress).toBe(false);
  });
});
