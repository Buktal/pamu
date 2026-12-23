/**
 * Integration tests for the expanded-directory watcher transport seam and the composer `@` reference bridge.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  WorkspaceDirectoriesChangedEvent,
  WorkspaceReference,
} from "@pamu/contracts";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  onWorkspaceDirectoriesChanged,
  watchWorkspaceDirectories,
} from "@/agent/client";
import { useDraftStore } from "@/state";

afterEach(() => {
  useDraftStore.getState().reset();
  resetTestTransports();
});

describe("expanded-directory watcher transport & composer bridge", () => {
  test("tracks watched expanded directories, rejects boundary violations, and delivers change events", async () => {
    let watched: { workspaceId: string | null; relativeDirs: string[] } = {
      workspaceId: null,
      relativeDirs: [],
    };
    const dirChannel = createEventChannel<WorkspaceDirectoriesChangedEvent>();

    installTestTransports({
      agent: {
        onWorkspaceDirectoriesChanged: dirChannel.subscribe,
        watchWorkspaceDirectories: async ({ workspaceId, relativeDirs }) => {
          for (const dir of relativeDirs) {
            const segments = dir.split(/[\\/]/);
            if (segments.includes("..") || segments.includes(".git")) {
              throw createCommandFailure(
                "invalid_workspace_reference",
                `Invalid directory path: ${dir}`,
              );
            }
          }
          watched = {
            workspaceId,
            relativeDirs: [...new Set(relativeDirs)],
          };
        },
      },
    });

    const received: WorkspaceDirectoriesChangedEvent[] = [];
    const unlisten = await onWorkspaceDirectoriesChanged((event) => {
      received.push(event);
    });

    await watchWorkspaceDirectories({
      workspaceId: "ws-1",
      relativeDirs: ["", "src", "src/components", "src"],
    });
    expect(watched).toEqual({
      workspaceId: "ws-1",
      relativeDirs: ["", "src", "src/components"],
    });

    dirChannel.emit({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "",
      relativeDirs: ["src"],
    });
    expect(received).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: null,
        executionRootKey: "",
        relativeDirs: ["src"],
      },
    ]);

    await expect(
      watchWorkspaceDirectories({
        workspaceId: "ws-1",
        relativeDirs: ["../escape"],
      }),
    ).rejects.toThrow();

    await expect(
      watchWorkspaceDirectories({
        workspaceId: "ws-1",
        relativeDirs: [".git"],
      }),
    ).rejects.toThrow();

    await watchWorkspaceDirectories({
      workspaceId: null,
      relativeDirs: [],
    });
    expect(watched).toEqual({
      workspaceId: null,
      relativeDirs: [],
    });

    unlisten();
  });

  test("queues inserted `@` workspace references via draftStore when an editable composer is mounted and rejects when unmounted", () => {
    const ref: WorkspaceReference = {
      relativePath: "src/App.tsx",
      label: "App.tsx",
      kind: "file" as const,
    };

    expect(
      useDraftStore
        .getState()
        .enqueueComposerInsert({ kind: "reference", reference: ref }),
    ).toBe(false);
    expect(useDraftStore.getState().pendingComposerInserts).toHaveLength(0);

    const detach = useDraftStore.getState().attachComposerReferenceTarget();
    expect(
      useDraftStore
        .getState()
        .enqueueComposerInsert({ kind: "reference", reference: ref }),
    ).toBe(true);
    const pending = useDraftStore.getState().pendingComposerInserts[0];
    expect(pending?.kind).toBe("reference");
    if (pending?.kind === "reference") {
      expect(pending.reference).toEqual(ref);
      useDraftStore.getState().consumeComposerInsert(pending.seq);
    }
    expect(useDraftStore.getState().pendingComposerInserts).toHaveLength(0);

    detach();
    expect(
      useDraftStore
        .getState()
        .enqueueComposerInsert({ kind: "reference", reference: ref }),
    ).toBe(false);
  });
});
