/**
 * Tests for Regenerate Last Assistant Reply and Native Mid-Turn Steer:
 * timeline `isLatestStandardTurn` marking, Regenerate footer button gating, `submitRegenerateTurn`,
 * `ComposerSubmitControls` Steer vs Send-Now switching, `UserSteerRow` inline status rendering,
 * and `steerActiveTurnFromComposer` draft clearing/preservation.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { Turn } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installFakeTauriBridge,
  resetTauriBridge,
} from "#test/support/fakeTauriBridge";
import { resetTestTransports } from "#test/support/transportHarness";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ComposerSubmitControls } from "@/features/threads/composer/ThreadComposerSlots";
import { isLeadingSlashCommandPrompt } from "@/features/threads/composer-editor/slashCommandHelpers";
import { steerActiveTurnFromComposer } from "@/features/threads/submission/followupQueueOperations";
import type { ThreadActivityState } from "@/features/threads/submission/threadActivityModel";
import { submitRegenerateTurn } from "@/features/threads/submission/turnSubmission";
import { TurnSubmitGuard } from "@/features/threads/submission/turnSubmitGuard";
import { resolveActiveTurnModEnterHandler } from "@/features/threads/ThreadComposerArea";
import { buildThreadDailyDriverParams } from "@/features/threads/threadViewProps";
import { TimelineTurnRow } from "@/features/threads/timeline/TimelineTurnRow";
import {
  buildTimelineRows,
  findTimelineMatches,
} from "@/features/threads/timeline/timelineModel";
import { resolveTraceStepTitle } from "@/features/threads/trace/TraceStepTree";
import { buildTraceModel } from "@/features/threads/trace/traceModel";
import { AssistantMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { buildTurnWorkPresentation } from "@/features/threads/turn/turnWorkModel";
import i18n from "@/i18n";
import { useDraftStore } from "@/state";

afterEach(() => {
  resetTauriBridge();
  resetTestTransports();
  useDraftStore.getState().reset();
});

function renderWrapped(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <TooltipProvider>{element}</TooltipProvider>
    </I18nextProvider>,
  );
}

function makeTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: "turn-1",
    kind: "standard",
    ordinal: 1,
    instanceId: "claude",
    provider: "claude",
    modelId: "claude-sonnet-4-6",
    prompt: "Explain this function",
    response: "It computes the sum.",
    status: "completed",
    permissionMode: "ask",
    attachments: [],
    references: [],
    skills: [],
    error: null,
    items: [
      {
        kind: "assistant_text",
        id: "txt-1",
        text: "It computes the sum.",
        createdAt: 1000,
      },
    ],
    failure: null,
    checkpoint: null,
    startedAt: 1000,
    completedAt: 2000,
    ...overrides,
  };
}

function makeRunningActivity(): ThreadActivityState {
  return {
    phase: "streaming",
    composerMode: "interactive",
    isArchived: false,
    isInstanceDeleted: false,
    activeTurnRunning: true,
    activeTurnInterruptible: true,
    activeTurnStopping: false,
    composerEditable: true,
    composerPlusDisabled: false,
    attachmentsDisabled: false,
    sendDisabled: true,
    canInterrupt: true,
    isStopping: false,
    canAcceptTurnSubmission: false,
    canRetryLatestFailedTurn: false,
    retryDisabled: true,
    canConfirmRecovery: false,
    showRecoveryBanner: false,
    showInteractionDock: false,
  };
}

describe("Regenerate last reply & Native mid-turn steer", () => {
  test("buildTimelineRows marks only the latest standard turn and AssistantMessageRow gates Regenerate button", () => {
    const first = makeTurn({ id: "t-1", ordinal: 1, status: "completed" });
    const latest = makeTurn({ id: "t-2", ordinal: 2, status: "interrupted" });
    const compaction = makeTurn({
      id: "t-3",
      kind: "compaction",
      ordinal: 3,
      status: "completed",
    });

    const rows = buildTimelineRows([first, latest, compaction]);
    expect(rows.map((r) => r.isLatestStandardTurn)).toEqual([
      false,
      true,
      false,
    ]);

    // When newer paginated history exists, no loaded turn may claim isLatestStandardTurn.
    const pagedRows = buildTimelineRows([first, latest], null, true);
    expect(pagedRows.map((r) => r.isLatestStandardTurn)).toEqual([
      false,
      false,
    ]);

    const earlierHtml = renderWrapped(
      <AssistantMessageRow
        threadId="th-1"
        turn={first}
        hasPendingInteraction={false}
        canRetry={false}
        retryDisabled={false}
        onRetryTurn={() => {}}
        isLatestStandardTurn={false}
        onRegenerateTurn={() => {}}
        matches={[]}
        activeMatchIndex={-1}
      />,
    );
    expect(earlierHtml).not.toContain(
      'data-testid="regenerate-assistant-turn-button"',
    );

    const latestHtml = renderWrapped(
      <AssistantMessageRow
        threadId="th-1"
        turn={latest}
        hasPendingInteraction={false}
        canRetry={false}
        retryDisabled={false}
        onRetryTurn={() => {}}
        isLatestStandardTurn={true}
        onRegenerateTurn={() => {}}
        matches={[]}
        activeMatchIndex={-1}
      />,
    );
    expect(latestHtml).toContain(
      'data-testid="regenerate-assistant-turn-button"',
    );

    // Synthetic fork-notice-only turns must never render Regenerate.
    const forkTurn = makeTurn({
      id: "t-fork",
      prompt: "",
      items: [
        {
          kind: "fork_notice",
          id: "fn-1",
          sourceThreadId: "th-parent",
          sourceThreadTitle: "Parent",
          sourceTurnId: "t-src",
          sourceTurnOrdinal: 1,
          createdAt: 1000,
        },
      ],
    });
    const forkHtml = renderWrapped(
      <AssistantMessageRow
        threadId="th-1"
        turn={forkTurn}
        hasPendingInteraction={false}
        canRetry={false}
        retryDisabled={false}
        onRetryTurn={() => {}}
        isLatestStandardTurn={true}
        onRegenerateTurn={() => {}}
        matches={[]}
        activeMatchIndex={-1}
      />,
    );
    expect(forkHtml).not.toContain(
      'data-testid="regenerate-assistant-turn-button"',
    );
  });

  test("submitRegenerateTurn invokes agent_regenerate_turn with current composer execution settings", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        agent_regenerate_turn: () => ({
          turn: makeTurn({ id: "t-new" }),
          skippedAttachmentCount: 0,
        }),
      },
    });
    const guard = new TurnSubmitGuard();
    const ok = await submitRegenerateTurn({
      canRegenerate: true,
      guard,
      threadId: "th-1",
      sourceTurnId: "t-2",
      execution: {
        instanceId: "claude",
        permissionMode: "auto_edit",
        modelId: "claude-opus-4-6",
        reasoningEffort: "high",
      },
      pendingRecoveryTurnId: null,
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onDismissRecovery: () => {},
      onFailure: () => {},
      fallbackError: "failed",
      persistExecutionDefaults: false,
    });
    expect(ok).toBe(true);
    expect(fake.invokes).toEqual([
      {
        command: "agent_regenerate_turn",
        args: {
          threadId: "th-1",
          input: {
            sourceTurnId: "t-2",
            permissionMode: "auto_edit",
            modelId: "claude-opus-4-6",
            reasoningEffort: "high",
          },
        },
      },
    ]);
  });

  test("ComposerSubmitControls switches between steer-turn-button and send-now-followup-button by capability", () => {
    const activity = makeRunningActivity();
    const queue = {
      items: [],
      editingSession: null,
      hasUnsentDraft: true,
      canSteerActiveTurn: true,
      onEnqueue: () => {},
      onSendNowFromComposer: () => {},
      onSteerFromComposer: () => {},
      onEdit: () => {},
      onSaveEdit: () => {},
      onCancelEdit: () => {},
      onReorder: () => {},
      onRemove: () => {},
    };

    const steerHtml = renderWrapped(
      <ComposerSubmitControls
        activity={activity}
        isSubmitting={false}
        exitSettling={false}
        followupQueue={queue}
        canSteerActiveTurn={true}
        hasQueueableContent={true}
        onInterrupt={() => {}}
        onSend={() => {}}
      />,
    );
    expect(steerHtml).toContain('data-testid="steer-turn-button"');
    expect(steerHtml).not.toContain('data-testid="send-now-followup-button"');

    const fallbackHtml = renderWrapped(
      <ComposerSubmitControls
        activity={activity}
        isSubmitting={false}
        exitSettling={false}
        followupQueue={queue}
        canSteerActiveTurn={false}
        hasQueueableContent={true}
        onInterrupt={() => {}}
        onSend={() => {}}
      />,
    );
    expect(fallbackHtml).toContain('data-testid="send-now-followup-button"');
    expect(fallbackHtml).not.toContain('data-testid="steer-turn-button"');

    // During dedicated compaction (no active standard turn), submit control switches to queue follow-up.
    const idleActivity: ThreadActivityState = {
      ...activity,
      phase: "idle",
      activeTurnRunning: false,
      activeTurnInterruptible: false,
      canInterrupt: false,
      canAcceptTurnSubmission: true,
      sendDisabled: false,
    };
    const compactingHtml = renderWrapped(
      <ComposerSubmitControls
        activity={idleActivity}
        isSubmitting={false}
        exitSettling={false}
        followupQueue={queue}
        canSteerActiveTurn={false}
        compactionRunning={true}
        hasQueueableContent={true}
        onInterrupt={() => {}}
        onSend={() => {}}
      />,
    );
    expect(compactingHtml).toContain('data-testid="queue-followup-button"');
    expect(compactingHtml).not.toContain('data-testid="steer-turn-button"');
  });

  test("renders inline UserSteerRow chronologically across pending, accepted, and rejected statuses", () => {
    const turn = makeTurn({
      status: "running",
      items: [
        {
          kind: "assistant_text",
          id: "a-1",
          text: "First part",
          createdAt: 1000,
        },
        {
          kind: "user_steer",
          id: "st-1",
          prompt: "Use TypeScript strict mode",
          attachments: [],
          references: [],
          status: "accepted",
          reason: null,
          createdAt: 1200,
          settledAt: 1250,
        },
        {
          kind: "user_steer",
          id: "st-2",
          prompt: "Late steer",
          attachments: [],
          references: [],
          status: "rejected",
          reason: "turn already finishing",
          createdAt: 1300,
          settledAt: 1350,
        },
        {
          kind: "assistant_text",
          id: "a-2",
          text: "Second part",
          createdAt: 1400,
        },
      ],
    });
    const presentation = buildTurnWorkPresentation(turn);
    expect(presentation.segments.map((s) => s.kind)).toEqual([
      "assistant_text",
      "user_steer",
      "user_steer",
      "assistant_text",
    ]);

    const html = renderWrapped(
      <AssistantMessageRow
        threadId="th-1"
        turn={turn}
        hasPendingInteraction={false}
        presentation={presentation}
        canRetry={false}
        retryDisabled={false}
        onRetryTurn={() => {}}
        matches={[]}
        activeMatchIndex={-1}
      />,
    );
    expect(html).toContain('data-testid="user-steer-row"');
    expect(html).toContain('data-steer-status="accepted"');
    expect(html).toContain('data-steer-status="rejected"');
    expect(html).toContain("Use TypeScript strict mode");
    expect(html).toContain("turn already finishing");

    // Verify Call Trace preserves user_steer as a first-class step with localized title.
    const trace = buildTraceModel({
      turns: [turn],
      turnUsage: [],
      usageSummary: null,
      nowMs: 2000,
    });
    const steerSteps = trace.steps.filter((s) => s.kind === "user_steer");
    expect(steerSteps.length).toBe(2);
    const firstSteer = steerSteps[0];
    expect(firstSteer).toBeDefined();
    expect(firstSteer?.preview).toBe("Use TypeScript strict mode");
    expect(steerSteps[1]?.isAnomaly).toBe(true);
    if (firstSteer) {
      expect(
        resolveTraceStepTitle(firstSteer, (key) => String(i18n.t(key))),
      ).not.toBe("user_steer");
    }
  });

  test("steerActiveTurnFromComposer clears draft on success and preserves draft on error", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        agent_steer_turn: () => ({ steerId: "st-9", turnId: "t-1" }),
      },
    });
    useDraftStore
      .getState()
      .setThreadDraft("th-1", "Pivot to unit tests", null);

    const ok = await steerActiveTurnFromComposer({
      threadId: "th-1",
      activeTurnRunning: true,
      isArchived: false,
      exitSettling: false,
      hasPendingRequests: false,
      hasPendingProviderSwitch: false,
      messages: {
        providerSwitchBlocked: "switch blocked",
        attachmentsBlocked: "att blocked",
        queueFull: "full",
      },
    });
    expect(ok).toBe(true);
    expect(fake.invokes[0]?.command).toBe("agent_steer_turn");
    expect(useDraftStore.getState().threadDrafts["th-1"] ?? "").toBe("");

    // Preserve draft on failure.
    resetTauriBridge();
    installFakeTauriBridge({
      handlers: {
        agent_steer_turn: () => {
          throw {
            code: "turn_not_active",
            errorId: "err-st-1",
            detail: "turn finished",
          };
        },
      },
    });
    useDraftStore.getState().setThreadDraft("th-1", "Keep this steer", null);
    const failed = await steerActiveTurnFromComposer({
      threadId: "th-1",
      activeTurnRunning: true,
      isArchived: false,
      exitSettling: false,
      hasPendingRequests: false,
      hasPendingProviderSwitch: false,
      messages: {
        providerSwitchBlocked: "switch blocked",
        attachmentsBlocked: "att blocked",
        queueFull: "full",
      },
    });
    expect(failed).toBe(false);
    expect(useDraftStore.getState().threadDrafts["th-1"]).toBe(
      "Keep this steer",
    );
    expect(useDraftStore.getState().threadSendErrors["th-1"]).toBeTruthy();
  });

  test("Mod+F search routes user_steer matches to UserSteerRow without corrupting UserMessageRow", () => {
    const turn = makeTurn({
      prompt: "Original user prompt text",
      status: "running",
      items: [
        {
          kind: "assistant_text",
          id: "a-1",
          text: "Working on it",
          createdAt: 1000,
        },
        {
          kind: "user_steer",
          id: "st-search-1",
          prompt: "Switch to strict verification token",
          attachments: [],
          references: [],
          status: "accepted",
          reason: null,
          createdAt: 1200,
          settledAt: 1250,
        },
      ],
    });
    const rows = buildTimelineRows([turn]);
    const matches = findTimelineMatches(rows, "verification");
    expect(matches.length).toBe(1);
    expect(matches[0]?.targetKind).toBe("user_steer");
    expect(matches[0]?.targetId).toBe("st-search-1");

    const row = rows[0];
    expect(row).toBeDefined();
    if (!row) return;
    const html = renderWrapped(
      <TimelineTurnRow
        threadId="th-1"
        row={row}
        isFirstRow={true}
        rowMatches={matches}
        searchQuery="verification"
        activeMatchIndex={0}
        retryDisabled={false}
        onRetryTurn={() => {}}
        showMarkdownFallbackRing={false}
        cancellingCompaction={false}
      />,
    );
    const userBubbleIdx = html.indexOf('data-testid="user-message-bubble"');
    const steerRowIdx = html.indexOf('data-testid="user-steer-row"');
    expect(userBubbleIdx).toBeGreaterThan(-1);
    expect(steerRowIdx).toBeGreaterThan(userBubbleIdx);
    const userBubbleSection = html.slice(userBubbleIdx, steerRowIdx);
    const steerRowSection = html.slice(steerRowIdx);
    expect(userBubbleSection).not.toContain("<mark");
    expect(steerRowSection).toContain("<mark");
    expect(steerRowSection).toContain("verification");
  });

  test("distinguishes leading slash commands from filesystem path prefixes and double-slash comments", () => {
    expect(isLeadingSlashCommandPrompt("/compact")).toBe(true);
    expect(isLeadingSlashCommandPrompt("  /review:pr 123")).toBe(true);
    expect(isLeadingSlashCommandPrompt("/compact\nfocus on auth")).toBe(true);
    expect(isLeadingSlashCommandPrompt("/init_v2-beta")).toBe(true);

    expect(isLeadingSlashCommandPrompt("/src/app.ts fix bug")).toBe(false);
    expect(isLeadingSlashCommandPrompt("/etc/hosts")).toBe(false);
    expect(isLeadingSlashCommandPrompt("/Users/dev/project")).toBe(false);
    expect(isLeadingSlashCommandPrompt("// comment about /compact")).toBe(
      false,
    );
    expect(isLeadingSlashCommandPrompt("/")).toBe(false);
    expect(isLeadingSlashCommandPrompt("/123")).toBe(false);
    expect(isLeadingSlashCommandPrompt("check /src/app.ts")).toBe(false);
  });

  test("gates canSteerActiveTurn strictly to activeTurn.status === running", () => {
    const baseThread = {
      id: "th-steer-gate",
      workspaceId: "ws-1",
      worktreePath: null,
    } as Parameters<typeof buildThreadDailyDriverParams>[0]["thread"];
    const baseSummary = {
      snapshot: {
        capabilities: { steer: true },
      },
      turns: [],
      compactionState: "idle",
      isArchived: false,
    };
    const baseActions = {
      activity: makeRunningActivity(),
      handleCompact: async () => true,
    } as unknown as Parameters<
      typeof buildThreadDailyDriverParams
    >[0]["actions"];
    const baseSession = {
      hasUnsentDraft: true,
    } as Parameters<typeof buildThreadDailyDriverParams>[0]["session"];
    const editorRef = { current: null };

    const startingParams = buildThreadDailyDriverParams({
      thread: baseThread,
      workspace: null,
      summary: {
        ...baseSummary,
        activeTurn: makeTurn({ status: "starting" }),
      } as unknown as Parameters<
        typeof buildThreadDailyDriverParams
      >[0]["summary"],
      actions: baseActions,
      session: baseSession,
      hasPendingInteraction: false,
      hasPendingProviderSwitch: false,
      exitSettling: false,
      composerEditorRef: editorRef,
    });
    expect(startingParams.canSteerActiveTurn).toBe(false);

    const stoppingParams = buildThreadDailyDriverParams({
      thread: baseThread,
      workspace: null,
      summary: {
        ...baseSummary,
        activeTurn: makeTurn({ status: "stopping" }),
      } as unknown as Parameters<
        typeof buildThreadDailyDriverParams
      >[0]["summary"],
      actions: baseActions,
      session: baseSession,
      hasPendingInteraction: false,
      hasPendingProviderSwitch: false,
      exitSettling: false,
      composerEditorRef: editorRef,
    });
    expect(stoppingParams.canSteerActiveTurn).toBe(false);

    const runningParams = buildThreadDailyDriverParams({
      thread: baseThread,
      workspace: null,
      summary: {
        ...baseSummary,
        activeTurn: makeTurn({ status: "running" }),
      } as unknown as Parameters<
        typeof buildThreadDailyDriverParams
      >[0]["summary"],
      actions: baseActions,
      session: baseSession,
      hasPendingInteraction: false,
      hasPendingProviderSwitch: false,
      exitSettling: false,
      composerEditorRef: editorRef,
    });
    expect(runningParams.canSteerActiveTurn).toBe(true);
  });

  test("routes Mod+Enter to follow-up queue on steer-capable runtimes when input is non-steerable or turn is starting, while preserving non-steer interrupt fallback", () => {
    const called: string[] = [];
    const followupQueue = {
      items: [],
      editingSession: null,
      hasUnsentDraft: true,
      canSteerActiveTurn: false,
      onEnqueue: () => called.push("enqueue"),
      onSendNowFromComposer: () => called.push("send_now"),
      onSteerFromComposer: () => called.push("steer"),
      onEdit: () => {},
      onSaveEdit: () => {},
      onCancelEdit: () => {},
      onReorder: () => {},
      onRemove: () => {},
    };

    // Steer-capable runtime + steerable running turn -> native steer.
    resolveActiveTurnModEnterHandler({
      editingQueuedFollowup: false,
      activeTurnRunning: true,
      canInterrupt: true,
      providerSupportsSteer: true,
      canSteerActiveTurn: true,
      followupQueue,
    })?.();

    // Steer-capable runtime + non-steerable input or starting turn -> follow-up queue (never silent interrupt).
    resolveActiveTurnModEnterHandler({
      editingQueuedFollowup: false,
      activeTurnRunning: true,
      canInterrupt: true,
      providerSupportsSteer: true,
      canSteerActiveTurn: false,
      followupQueue,
    })?.();

    // Non-steer runtime -> preserves ADR 0006 interrupt-and-send-now fallback.
    resolveActiveTurnModEnterHandler({
      editingQueuedFollowup: false,
      activeTurnRunning: true,
      canInterrupt: true,
      providerSupportsSteer: false,
      canSteerActiveTurn: false,
      followupQueue,
    })?.();

    expect(called).toEqual(["steer", "enqueue", "send_now"]);
  });

  test("steerActiveTurnFromComposer steers leading file paths and queues non-steerable slash commands or skills", async () => {
    const fake = installFakeTauriBridge({
      handlers: {
        agent_steer_turn: () => ({ steerId: "st-path", turnId: "t-1" }),
        agent_enqueue_thread_followup: () => ({
          threadId: "th-path",
          items: [
            {
              id: "fq-slash-1",
              prompt: "/review:pr 42",
              richPromptJson: null,
              references: [],
              skills: [],
              attachments: [],
              createdAt: 1000,
              updatedAt: 1000,
            },
          ],
          pauseReason: null,
          pendingImmediateItemId: null,
          editing: false,
        }),
      },
    });
    const messages = {
      providerSwitchBlocked: "switch blocked",
      attachmentsBlocked: "att blocked",
      queueFull: "full",
    };

    const dispatchCommands = () =>
      fake.invokes
        .map((call) => call.command)
        .filter(
          (cmd) =>
            cmd === "agent_steer_turn" ||
            cmd === "agent_enqueue_thread_followup",
        );

    // Path prefix `/src/...` is NOT a slash command and steers cleanly.
    useDraftStore
      .getState()
      .setThreadDraft("th-path", "/src/app.ts fix strict null check", null);
    const steered = await steerActiveTurnFromComposer({
      threadId: "th-path",
      activeTurnRunning: true,
      isArchived: false,
      exitSettling: false,
      hasPendingRequests: false,
      hasPendingProviderSwitch: false,
      messages,
    });
    expect(steered).toBe(true);
    expect(dispatchCommands()).toEqual(["agent_steer_turn"]);

    // Genuine leading slash command routes to follow-up queue instead of agent_steer_turn.
    useDraftStore.getState().setThreadDraft("th-path", "/review:pr 42", null);
    const queued = await steerActiveTurnFromComposer({
      threadId: "th-path",
      activeTurnRunning: true,
      isArchived: false,
      exitSettling: false,
      hasPendingRequests: false,
      hasPendingProviderSwitch: false,
      messages,
    });
    expect(queued).toBe(true);
    expect(dispatchCommands()).toEqual([
      "agent_steer_turn",
      "agent_enqueue_thread_followup",
    ]);

    // Skill-bearing input also routes to follow-up queue rather than agent_steer_turn.
    useDraftStore.getState().setThreadDraft("th-path", "run $tdd", {
      editorStateJson: "",
      references: [],
      skills: [
        {
          name: "tdd",
          path: "/skills/tdd/SKILL.md",
          userInvocationOnly: false,
        },
      ],
    });
    const skillQueued = await steerActiveTurnFromComposer({
      threadId: "th-path",
      activeTurnRunning: true,
      isArchived: false,
      exitSettling: false,
      hasPendingRequests: false,
      hasPendingProviderSwitch: false,
      messages,
    });
    expect(skillQueued).toBe(true);
    expect(dispatchCommands()).toEqual([
      "agent_steer_turn",
      "agent_enqueue_thread_followup",
      "agent_enqueue_thread_followup",
    ]);
  });
});
