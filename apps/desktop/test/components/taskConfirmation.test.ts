/** Static-markup tests for the shared TaskConfirmationBody and TaskWorkSummary components. */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  TaskConfirmationBody,
  TaskWorkSummary,
} from "@/components/task-confirmation";
import i18n from "@/i18n";
import { createExitSummary } from "../support/runtimeFixtures";

// Renders a node inside I18nextProvider using English copy for deterministic assertions.
async function render(node: ReturnType<typeof createElement>): Promise<string> {
  await i18n.changeLanguage("en-US");
  return renderToStaticMarkup(createElement(I18nextProvider, { i18n }, node));
}

describe("TaskWorkSummary", () => {
  test("renders nothing when the exit summary has no active tasks", async () => {
    const html = await render(
      createElement(TaskWorkSummary, { summary: createExitSummary() }),
    );
    expect(html).toBe("");
  });

  test("renders all populated exit-barrier task categories in deterministic order", async () => {
    const summary = createExitSummary({
      activeTurns: [
        {
          threadId: "th-1",
          threadTitle: "Active turn thread",
          provider: "claude",
          turnId: "turn-1",
          status: "stopping",
          pendingRequests: 0,
        },
      ],
      pendingInteractions: [
        {
          threadId: "th-1",
          threadTitle: "Active turn thread",
          turnId: "turn-1",
          requestId: "req-1",
          kind: "question",
          summary: "Choose target branch",
        },
      ],
      activeWorktreeCreations: [
        {
          operationId: "wt-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          branchName: "feat/demo",
          worktreePath: "/tmp/wt",
        },
      ],
      activeCheckpointRestores: [
        {
          txId: "cp-1",
          threadId: "th-1",
          threadTitle: "Restore thread",
          targetTurnId: "turn-1",
          executionRoot: "/tmp/repo",
          selectedFileCount: 2,
        },
      ],
      activeGitDeliveries: [
        {
          operationId: "gd-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          executionRoot: "/tmp/repo",
          branchName: "feat/demo",
          remoteName: "origin",
          kind: "push",
        },
      ],
      activeCompactions: [
        {
          threadId: "th-2",
          threadTitle: "Compacting thread",
          provider: "codex",
          turnId: "turn-2",
          status: "queued",
        },
      ],
      activeTerminals: [
        {
          terminalId: "term-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          title: "pwsh",
          shell: "pwsh.exe",
        },
      ],
      activeLocalGitWrites: [
        {
          operationId: "gw-1",
          workspaceId: "ws-1",
          workspaceName: "Pamu",
          kind: "commit",
          detail: "feat: demo",
        },
      ],
      activeMcpToolCalls: [
        {
          callId: "mcp-1",
          serverId: "srv-1",
          serverName: "docs-mcp",
          toolName: "search_docs",
        },
      ],
      activeInstallerTasks: [
        {
          taskId: "inst-1",
          targetId: "claude",
          displayName: "Claude Code",
          action: "upgrade",
          stage: "running",
        },
      ],
    });

    const html = await render(createElement(TaskWorkSummary, { summary }));
    expect(html).toContain('data-testid="task-work-summary"');
    const orderedMarkers = [
      "Active turn thread",
      "Choose target branch",
      'data-testid="exit-worktree-creations-section"',
      'data-testid="exit-checkpoint-restores-section"',
      'data-testid="exit-git-deliveries-section"',
      'data-testid="exit-compactions-section"',
      'data-testid="exit-terminals-section"',
      'data-testid="exit-local-git-writes-section"',
      'data-testid="exit-mcp-tool-calls-section"',
      'data-testid="exit-installer-tasks-section"',
    ];
    let previousIndex = -1;
    for (const marker of orderedMarkers) {
      const nextIndex = html.indexOf(marker);
      expect(nextIndex).toBeGreaterThan(previousIndex);
      previousIndex = nextIndex;
    }
  });
});

describe("TaskConfirmationBody", () => {
  test("locks both actions and displays busyLabel while settlement is active", async () => {
    const html = await render(
      createElement(TaskConfirmationBody, {
        title: "Confirm action",
        description: "Pending work will stop.",
        summary: createExitSummary(),
        busy: true,
        cancelLabel: "Stay",
        confirmLabel: "Confirm",
        busyLabel: "Settling...",
        onCancel: () => {},
        onConfirm: () => {},
      }),
    );

    expect(html).toContain("Settling...");
    expect(html).not.toContain(">Confirm<");
    expect(html).not.toContain('data-testid="task-work-summary"');
    expect(html.match(/<button\b[^>]*\sdisabled=""/g)?.length).toBe(2);
  });
});
