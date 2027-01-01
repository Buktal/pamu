/**
 * Black-box tests verifying external MCP thread presentation in the workspace sidebar
 * (subtle monochrome source icon with `clientInfo.name` attribution) and human approval
 * flow through the existing `InteractionDock` + `respondToInteraction` IPC seam.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { InteractionRequest, Thread } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { respondInteraction } from "@/agent/client";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarThreadRow } from "@/features/shell/sidebar/SidebarThreadRow";
import { InteractionDock } from "@/features/threads/interactions/InteractionDock";
import i18n from "@/i18n";

function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-ext-1",
    workspaceId: "ws-1",
    workspace: "/repo/pamu",
    worktreePath: null,
    worktreeBranch: null,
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
    instanceAccentColor: "orange",
    instanceDeleted: false,
    title: "Refactor auth guard",
    isTitleLocked: false,
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    sideChatParentThreadId: null,
    origin: "desktop",
    mcpCallerLabel: null,
    mcpParentThreadId: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "auto_edit",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{node}</TooltipProvider>
    </I18nextProvider>,
  );
}

let restoreTransports: (() => void) | null = null;

afterEach(async () => {
  restoreTransports?.();
  restoreTransports = null;
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Sidebar external MCP thread source indicator and InteractionDock approval", () => {
  test("renders subtle monochrome source icon with caller label strictly for mcp_external threads", async () => {
    await i18n.changeLanguage("en-US");
    const commonProps = {
      isSelected: false,
      locale: "en-US",
      nowMs: 1_700_000_060_000,
      onSelect: () => {},
      onRename: async () => true,
      onTogglePin: async () => {},
      onArchive: async () => {},
      onRequestDelete: () => {},
    };

    const externalWithCaller = renderHtml(
      <SidebarThreadRow
        {...commonProps}
        thread={makeThread({
          origin: "mcp_external",
          mcpCallerLabel: "Cursor",
        })}
      />,
    );
    expect(externalWithCaller).toContain(
      'data-testid="sidebar-thread-mcp-source"',
    );
    expect(externalWithCaller).toContain('aria-label="From Cursor"');
    expect(externalWithCaller).toContain("text-subtle-foreground");

    const externalNoCaller = renderHtml(
      <SidebarThreadRow
        {...commonProps}
        thread={makeThread({
          origin: "mcp_external",
          mcpCallerLabel: null,
        })}
      />,
    );
    expect(externalNoCaller).toContain(
      'data-testid="sidebar-thread-mcp-source"',
    );
    expect(externalNoCaller).toContain(
      'aria-label="Created via external MCP client"',
    );

    const desktopThread = renderHtml(
      <SidebarThreadRow
        {...commonProps}
        thread={makeThread({ origin: "desktop" })}
      />,
    );
    expect(desktopThread).not.toContain(
      'data-testid="sidebar-thread-mcp-source"',
    );

    const scheduledThread = renderHtml(
      <SidebarThreadRow
        {...commonProps}
        thread={makeThread({ origin: "scheduled_task" })}
      />,
    );
    expect(scheduledThread).not.toContain(
      'data-testid="sidebar-thread-mcp-source"',
    );
  });

  test("routes external MCP thread approval requests through InteractionDock and respondInteraction", async () => {
    await i18n.changeLanguage("en-US");
    const approvalRequest: InteractionRequest = {
      id: "req-mcp-approval-1",
      turnId: "turn-mcp-1",
      kind: "approval",
      title: "Run shell command",
      detail: "Allow external delegated task to run `cargo test`?",
      command: "cargo test",
      options: [
        { id: "allow", label: "Allow once", description: null },
        { id: "deny", label: "Deny", description: null },
      ],
    };

    const dockHtml = renderHtml(
      <InteractionDock
        threadId="thread-ext-1"
        requests={[approvalRequest]}
        snapshotHydrated
        workspacePath="/repo/pamu"
      />,
    );
    expect(dockHtml).toContain('data-interaction-dock="true"');
    expect(dockHtml).toContain("cargo test");
    expect(dockHtml).toContain("Allow once");
    expect(dockHtml).toContain("Deny");

    const received: Array<{
      threadId: string;
      requestId: string;
      optionId: string;
    }> = [];
    restoreTransports = installTestTransports({
      agent: {
        respondInteraction: async (params) => {
          received.push({
            threadId: params.threadId,
            requestId: params.requestId,
            optionId:
              params.reply.type === "choose" ? params.reply.optionId : "other",
          });
        },
      },
    });

    await respondInteraction({
      threadId: "thread-ext-1",
      requestId: "req-mcp-approval-1",
      reply: { type: "choose", optionId: "allow" },
      generationId: "gen-100",
      actionId: "act-200",
    });
    expect(received).toEqual([
      {
        threadId: "thread-ext-1",
        requestId: "req-mcp-approval-1",
        optionId: "allow",
      },
    ]);
  });

  test("renders URL elicitation open-link action and redacted hidden-field count disclosure", async () => {
    await i18n.changeLanguage("en-US");
    const urlElicitation: InteractionRequest = {
      id: "req-url-elicit-1",
      turnId: "turn-mcp-2",
      generationId: "gen-42",
      actionId: "act-99",
      kind: "approval",
      title: "MCP authorization: github",
      detail: "Complete OAuth sign-in in your browser.",
      command: null,
      url: "https://github.com/login/device",
      redactedFieldCount: 2,
      options: [
        { id: "accept", label: "Approve", description: null },
        { id: "decline", label: "Decline", description: null },
      ],
    };

    const dockHtml = renderHtml(
      <InteractionDock
        threadId="thread-ext-1"
        requests={[urlElicitation]}
        snapshotHydrated
        workspacePath="/repo/pamu"
      />,
    );
    expect(dockHtml).toContain('data-testid="approval-open-url-button"');
    expect(dockHtml).toContain("Open link");
    expect(dockHtml).toContain('data-testid="approval-redacted-fields-notice"');
    expect(dockHtml).toContain("2 sensitive input field(s) hidden");
  });
});
