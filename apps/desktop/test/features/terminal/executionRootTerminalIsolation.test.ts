/**
 * Behavior-driven TDD tests verifying ExecutionRoot isolation for the integrated terminal store:
 * - Independent tab groups per `rootKey` within the same workspace
 * - Forwarding `worktreePath` on `createTerminal` and `listTerminals`
 * - Enforcing 4 tabs per execution root and 8 active PTYs globally without closing existing PTYs
 * - Routing live `applySessionUpdate` events to the exact execution root bucket
 */
import { describe, expect, test } from "bun:test";
import {
  type CreateTerminalInput,
  MAX_ACTIVE_TERMINALS_GLOBAL,
  MAX_TERMINALS_PER_WORKSPACE,
  type TerminalSessionInfo,
} from "@pamu/contracts";
import {
  createTerminalStore,
  getExecutionRootTerminalState,
} from "@/features/terminal/terminalStore";
import { createExecutionRootTarget } from "@/lib/executionRoot";
import { createCommandFailure } from "../../support/transportHarness";

describe("ExecutionRoot integrated terminal isolation", () => {
  test("maintains independent tab buckets per execution root within one workspace and forwards worktreePath", async () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const wtRootA = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/a/pamu",
    });
    const wtRootB = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: "/wt/b/pamu",
    });

    const createdInputs: CreateTerminalInput[] = [];
    const listCalls: Array<{
      workspaceId?: string | null;
      worktreePath?: string | null;
    }> = [];
    const closedIds: string[] = [];
    const sessions = new Map<string, TerminalSessionInfo>();
    let seq = 0;

    const store = createTerminalStore({
      createTerminal: async (input) => {
        createdInputs.push({ ...input });
        const rootKey = input.worktreePath ?? "/repos/pamu";
        const activeInRoot = [...sessions.values()].filter(
          (s) =>
            s.workspaceId === input.workspaceId &&
            s.executionRootKey === rootKey &&
            (s.status === "running" || s.status === "starting"),
        ).length;
        if (activeInRoot >= MAX_TERMINALS_PER_WORKSPACE) {
          throw createCommandFailure("terminal_workspace_limit_reached");
        }
        const activeGlobal = [...sessions.values()].filter(
          (s) => s.status === "running" || s.status === "starting",
        ).length;
        if (activeGlobal >= MAX_ACTIVE_TERMINALS_GLOBAL) {
          throw createCommandFailure("terminal_global_limit_reached");
        }
        seq += 1;
        const info: TerminalSessionInfo = {
          terminalId: `term-${seq}`,
          workspaceId: input.workspaceId,
          worktreePath: input.worktreePath ?? null,
          executionRootKey: rootKey,
          cwd: rootKey,
          shell: "/bin/bash",
          label: input.label ?? `Pamu ${seq}`,
          status: "running",
          pid: 1000 + seq,
          exitCode: null,
          exitSignal: null,
          cols: 80,
          rows: 24,
          error: null,
          createdAt: seq,
          updatedAt: seq,
        };
        sessions.set(info.terminalId, info);
        return info;
      },
      listTerminals: async (workspaceId, worktreePath) => {
        listCalls.push({ workspaceId, worktreePath });
        const targetWt = worktreePath ?? null;
        return [...sessions.values()].filter(
          (s) =>
            (!workspaceId || s.workspaceId === workspaceId) &&
            s.worktreePath === targetWt,
        );
      },
      stopTerminal: async (terminalId) => {
        const s = sessions.get(terminalId);
        if (!s) throw new Error(`Missing terminal session ${terminalId}`);
        const next: TerminalSessionInfo = {
          ...s,
          status: "exited",
          exitCode: 0,
        };
        sessions.set(terminalId, next);
        return next;
      },
      restartTerminal: async (terminalId) => {
        const s = sessions.get(terminalId);
        if (!s) throw new Error(`Missing terminal session ${terminalId}`);
        const next: TerminalSessionInfo = {
          ...s,
          status: "running",
          exitCode: null,
        };
        sessions.set(terminalId, next);
        return next;
      },
      clearTerminal: async () => {},
      closeTerminal: async (terminalId) => {
        closedIds.push(terminalId);
        sessions.delete(terminalId);
      },
    });

    // Open drawer for main root -> spawns 1 tab in main root; create 3 more (reaches 4-tab root cap).
    await store.getState().openDrawerForRoot(mainRoot);
    await store.getState().createTab(mainRoot);
    await store.getState().createTab(mainRoot);
    await store.getState().createTab(mainRoot);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, mainRoot.rootKey)
        .tabs,
    ).toHaveLength(4);

    // 5th tab in main root hits per-execution-root 4-tab limit.
    const main5 = await store.getState().createTab(mainRoot);
    expect(main5).toBeNull();
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, mainRoot.rootKey)
        .notice?.kind,
    ).toBe("workspaceLimit");

    // Worktree A in the SAME workspace still has its own 4-tab quota (bringing global total to 8).
    for (let i = 0; i < 4; i += 1) {
      const created = await store.getState().createTab(wtRootA);
      expect(created?.worktreePath).toBe("/wt/a/pamu");
    }
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, wtRootA.rootKey)
        .tabs,
    ).toHaveLength(4);

    // Worktree B hits the global 8-PTY cap without closing any existing PTYs.
    const wtB1 = await store.getState().createTab(wtRootB);
    expect(wtB1).toBeNull();
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, wtRootB.rootKey)
        .notice?.kind,
    ).toBe("globalLimit");
    expect(closedIds).toEqual([]);

    // Syncing Worktree A returns only Worktree A sessions and preserves Main root sessions intact.
    await store.getState().syncTerminalsForRoot(wtRootA);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, wtRootA.rootKey)
        .tabs,
    ).toHaveLength(4);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, mainRoot.rootKey)
        .tabs,
    ).toHaveLength(4);
    expect(listCalls).toContainEqual({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
    });

    // applySessionUpdate updates only the matching execution root slice.
    const targetSession = getExecutionRootTerminalState(
      store.getState().byRoot,
      wtRootA.rootKey,
    ).tabs[0];
    if (!targetSession) throw new Error("Expected active Worktree A session");
    store.getState().applySessionUpdate({
      ...targetSession,
      status: "exited",
      exitCode: 42,
    });
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, wtRootA.rootKey)
        .tabs[0]?.exitCode,
    ).toBe(42);
    expect(
      getExecutionRootTerminalState(store.getState().byRoot, mainRoot.rootKey)
        .tabs[0]?.status,
    ).toBe("running");

    expect(
      createdInputs.filter((i) => i.worktreePath === "/wt/a/pamu"),
    ).toHaveLength(4);
  });

  test("defensively filters out worktree terminals when syncing the workspace main execution root", async () => {
    const mainRoot = createExecutionRootTarget({
      workspaceId: "ws-1",
      workspaceName: "Pamu",
      workspacePath: "/repos/pamu",
      worktreePath: null,
    });
    const mainSession: TerminalSessionInfo = {
      terminalId: "term-main",
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "/repos/pamu",
      cwd: "/repos/pamu",
      shell: "/bin/bash",
      label: "Pamu",
      status: "running",
      pid: 1001,
      exitCode: null,
      exitSignal: null,
      cols: 80,
      rows: 24,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const leakedWorktreeSession: TerminalSessionInfo = {
      ...mainSession,
      terminalId: "term-wt",
      worktreePath: "/wt/a1b2c3d4/pamu",
      executionRootKey: "/wt/a1b2c3d4/pamu",
      cwd: "/wt/a1b2c3d4/pamu",
      label: "Pamu WT",
      pid: 1002,
      createdAt: 2,
      updatedAt: 2,
    };

    const store = createTerminalStore({
      createTerminal: async () => mainSession,
      listTerminals: async () => [mainSession, leakedWorktreeSession],
      stopTerminal: async () => mainSession,
      restartTerminal: async () => mainSession,
      clearTerminal: async () => {},
      closeTerminal: async () => {},
    });

    const synced = await store.getState().syncTerminalsForRoot(mainRoot);
    expect(synced.map((s) => s.terminalId)).toEqual(["term-main"]);
    expect(
      getExecutionRootTerminalState(
        store.getState().byRoot,
        mainRoot.rootKey,
      ).tabs.map((s) => s.terminalId),
    ).toEqual(["term-main"]);
  });
});
