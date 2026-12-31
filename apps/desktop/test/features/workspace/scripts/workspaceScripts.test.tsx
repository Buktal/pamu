/**
 * Component and store tests for Workspace Scripts: TitleBar Run/Stop split button,
 * narrow-width responsive label collapse, live running popover state,
 * first-run repository script trust confirmation, and local SQLite script configuration.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ResolvedWorkspaceScript,
  TerminalSessionInfo,
  Workspace,
  WorkspaceScriptsSnapshot,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  resolvePrimaryScript,
  TitleBarScriptsMenuView,
} from "@/features/shell/titlebar/TitleBarScriptsMenu";
import { useWorkspaceScriptsStore } from "@/features/workspace/scripts";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useWorkbenchSyncStore } from "@/state";

const DEV_SCRIPT: ResolvedWorkspaceScript = {
  id: "dev",
  name: "Dev Server",
  command: "bun run dev",
  cwd: null,
  runMode: "nonconcurrent",
  source: "repo",
};

const TEST_SCRIPT: ResolvedWorkspaceScript = {
  id: "test",
  name: "Unit Tests",
  command: "bun test",
  cwd: null,
  runMode: "concurrent",
  source: "local",
};

const RUNNING_DEV_SESSION: TerminalSessionInfo = {
  terminalId: "term-dev-1",
  workspaceId: "ws-1",
  worktreePath: null,
  executionRootKey: "/repo",
  cwd: "/repo",
  shell: "/bin/sh",
  label: "Dev Server",
  scriptId: "dev",
  status: "running",
  pid: 9001,
  exitCode: null,
  exitSignal: null,
  cols: 120,
  rows: 32,
  error: null,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
};

afterEach(() => {
  resetTestTransports();
  useWorkspaceScriptsStore.getState().reset();
  useWorkbenchSyncStore.setState({ pendingTerminalSessionAdoption: null });
});

describe("TitleBarScriptsMenuView and resolvePrimaryScript", () => {
  test("renders idle Run split button with narrow-width label collapse class", () => {
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TitleBarScriptsMenuView
          scripts={[DEV_SCRIPT, TEST_SCRIPT]}
          activeScript={DEV_SCRIPT}
          runningByScriptId={new Map()}
          open={false}
          onOpenChange={() => {}}
          onRunScript={() => {}}
          onStopSession={() => {}}
          onConfigure={() => {}}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-testid="titlebar-scripts-split-button"');
    expect(html).toContain('data-running="false"');
    expect(html).toContain('data-testid="titlebar-scripts-label"');
    expect(html).toContain("@max-[620px]/titlebar:hidden");
    expect(html).toContain("Dev Server");
  });

  test("renders running Stop split button in destructive surface tint", () => {
    const runningMap = new Map<string, TerminalSessionInfo>([
      ["dev", RUNNING_DEV_SESSION],
    ]);
    expect(
      resolvePrimaryScript([DEV_SCRIPT, TEST_SCRIPT], null, runningMap),
    ).toEqual(DEV_SCRIPT);

    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <TitleBarScriptsMenuView
          scripts={[DEV_SCRIPT, TEST_SCRIPT]}
          activeScript={DEV_SCRIPT}
          runningByScriptId={runningMap}
          open={false}
          onOpenChange={() => {}}
          onRunScript={() => {}}
          onStopSession={() => {}}
          onConfigure={() => {}}
        />
      </I18nextProvider>,
    );

    expect(html).toContain('data-running="true"');
    expect(html).toContain("bg-destructive-surface");
    expect(html).toContain("Dev Server");
  });
});

describe("useWorkspaceScriptsStore trust prompt, execution, and local overrides", () => {
  test("prompts first-run trust for repo scripts, persists trust, and adopts spawned PTY", async () => {
    const rootKey = buildExecutionRootKey("ws-1", null);
    const calls: { trustedSaved: boolean; startedScriptId: string | null } = {
      trustedSaved: false,
      startedScriptId: null,
    };

    const snapshot: WorkspaceScriptsSnapshot = {
      workspaceId: "ws-1",
      worktreePath: null,
      scripts: [DEV_SCRIPT, TEST_SCRIPT],
      archiveCommand: null,
      diagnostic: null,
      trustedRepoScripts: false,
    };

    installTestTransports({
      agent: {
        listWorkspaceScripts: async () => snapshot,
        setWorkspaceTrustedRepoScripts: async ({ trusted }) => {
          calls.trustedSaved = trusted;
          return { id: "ws-1", trustedRepoScripts: trusted } as Workspace;
        },
        startWorkspaceScript: async (req) => {
          calls.startedScriptId = req.scriptId;
          return {
            terminal: RUNNING_DEV_SESSION,
            script: DEV_SCRIPT,
            stoppedTerminalIds: [],
          };
        },
        saveWorkspaceLocalScripts: async () => ({ id: "ws-1" }) as Workspace,
      },
    });

    await useWorkspaceScriptsStore.getState().loadScripts("ws-1", null);

    const runPromise = useWorkspaceScriptsStore.getState().runScript({
      workspaceId: "ws-1",
      workspaceName: "pamu",
      worktreePath: null,
      executionRoot: {
        workspaceId: "ws-1",
        workspaceName: "pamu",
        worktreePath: null,
        rootKey,
      },
      script: DEV_SCRIPT,
    });

    // Trust dialog must be queued before spawning the untrusted repository script.
    const pending = useWorkspaceScriptsStore.getState().pendingTrust;
    expect(pending).not.toBeNull();
    expect(pending?.command).toBe("bun run dev");
    expect(calls.startedScriptId).toBeNull();

    useWorkspaceScriptsStore
      .getState()
      .respondRepoScriptTrust({ run: true, rememberTrust: true });

    const started = await runPromise;
    expect(started?.terminal.terminalId).toBe("term-dev-1");
    expect(calls.trustedSaved).toBe(true);
    expect(calls.startedScriptId).toBe("dev");
    expect(
      useWorkspaceScriptsStore.getState().snapshotsByRoot[rootKey]
        ?.trustedRepoScripts,
    ).toBe(true);
    expect(
      useWorkbenchSyncStore.getState().pendingTerminalSessionAdoption?.session
        .terminalId,
    ).toBe("term-dev-1");
  });

  test("skips trust prompt for local scripts and saves local script overrides", async () => {
    const rootKey = buildExecutionRootKey("ws-1", null);
    let savedCount = 0;

    installTestTransports({
      agent: {
        listWorkspaceScripts: async () => ({
          workspaceId: "ws-1",
          worktreePath: null,
          scripts: [TEST_SCRIPT],
          archiveCommand: null,
          diagnostic: null,
          trustedRepoScripts: false,
        }),
        startWorkspaceScript: async () => ({
          terminal: {
            ...RUNNING_DEV_SESSION,
            terminalId: "term-test-1",
            scriptId: "test",
            label: "Unit Tests",
          },
          script: TEST_SCRIPT,
          stoppedTerminalIds: [],
        }),
        saveWorkspaceLocalScripts: async ({ scripts }) => {
          savedCount = scripts.length;
          return { id: "ws-1" } as Workspace;
        },
      },
    });

    await useWorkspaceScriptsStore.getState().loadScripts("ws-1", null);
    const result = await useWorkspaceScriptsStore.getState().runScript({
      workspaceId: "ws-1",
      workspaceName: "pamu",
      worktreePath: null,
      executionRoot: {
        workspaceId: "ws-1",
        workspaceName: "pamu",
        worktreePath: null,
        rootKey,
      },
      script: TEST_SCRIPT,
    });

    expect(useWorkspaceScriptsStore.getState().pendingTrust).toBeNull();
    expect(result?.terminal.terminalId).toBe("term-test-1");

    const saved = await useWorkspaceScriptsStore
      .getState()
      .saveLocalScripts("ws-1", null, [
        {
          id: "test",
          name: "Unit Tests",
          command: "bun test",
          cwd: null,
          runMode: "concurrent",
        },
      ]);
    expect(saved).toBe(true);
    expect(savedCount).toBe(1);
  });
});
