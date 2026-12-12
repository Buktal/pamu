/**
 * Unit tests for W5.3b composer & conversation daily-driver loop:
 * Copy Markdown buttons, Edit-and-resend action, ↑/↓ prompt history recall,
 * and bounded 16-item streaming follow-up queue UI/dispatch helpers.
 */

import { describe, expect, test } from "bun:test";
import type { Turn } from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  buildThreadPromptHistory,
  dequeueFollowup,
  enqueueFollowup,
  extractAssistantTurnMarkdown,
  MAX_QUEUED_FOLLOWUPS,
  removeQueuedFollowup,
  stepPromptHistory,
} from "@/features/threads/submission";
import {
  AssistantMessageRow,
  UserMessageRow,
} from "@/features/threads/turn/TurnMessageRows";
import i18n from "@/i18n";

function makeTurn(
  id: string,
  prompt: string,
  assistantTexts: string[],
  kind: Turn["kind"] = "standard",
): Turn {
  return {
    id,
    kind,
    ordinal: Number.parseInt(id, 10) || 1,
    instanceId: "claude",
    provider: "claude",
    modelId: null,
    status: "completed",
    permissionMode: "ask",
    prompt,
    response: assistantTexts.join("\n\n"),
    attachments: [],
    references: [],
    queue: null,
    items: assistantTexts.map((text, idx) => ({
      id: `item-${id}-${idx}`,
      kind: "assistant_text" as const,
      text,
      createdAt: 1_700_000_000_100 + idx,
    })),
    startedAt: 1_700_000_000_000,
    completedAt: 1_700_000_001_000,
    error: null,
    failure: null,
    checkpoint: null,
  };
}

describe("W5.3b daily-driver conversation & composer loop", () => {
  test("steps ↑/↓ through chronological prompt history and resets at bottom", () => {
    const history = buildThreadPromptHistory([
      makeTurn("1", "First prompt", ["Reply 1"]),
      makeTurn("2", "First prompt", ["Duplicate adjacent"]),
      makeTurn("3", "Compaction", [], "compaction"),
      makeTurn("4", "Second prompt", ["Reply 2"]),
    ]);
    expect(history).toEqual(["First prompt", "Second prompt"]);

    const s1 = stepPromptHistory(history, null, "up");
    expect(s1).toEqual({ cursor: 1, text: "Second prompt" });
    const s2 = stepPromptHistory(history, s1.cursor, "up");
    expect(s2).toEqual({ cursor: 0, text: "First prompt" });
    const s3 = stepPromptHistory(history, s2.cursor, "up");
    expect(s3).toEqual({ cursor: 0, text: "First prompt" });
    const s4 = stepPromptHistory(history, s3.cursor, "down");
    expect(s4).toEqual({ cursor: 1, text: "Second prompt" });
    const s5 = stepPromptHistory(history, s4.cursor, "down");
    expect(s5).toEqual({ cursor: null, text: "" });
  });

  test("enforces bounded 16-item FIFO follow-up queue with enqueue, dequeue, and remove", () => {
    let queue: ReturnType<typeof enqueueFollowup>["queue"] = [];
    expect(enqueueFollowup(queue, "   ").added).toBe(false);

    for (let i = 0; i < MAX_QUEUED_FOLLOWUPS; i += 1) {
      const res = enqueueFollowup(queue, `follow-up ${i}`);
      expect(res.added).toBe(true);
      queue = res.queue;
    }
    expect(queue.length).toBe(MAX_QUEUED_FOLLOWUPS);

    // Rejects 17th item once cap is reached
    const overflow = enqueueFollowup(queue, "overflow");
    expect(overflow.added).toBe(false);
    expect(overflow.queue.length).toBe(MAX_QUEUED_FOLLOWUPS);

    // FIFO dequeue
    const popped = dequeueFollowup(queue);
    expect(popped.next?.text).toBe("follow-up 0");
    expect(popped.queue.length).toBe(MAX_QUEUED_FOLLOWUPS - 1);

    // Individual remove
    const targetId = popped.queue[0].id;
    const afterRemove = removeQueuedFollowup(popped.queue, targetId);
    expect(afterRemove.length).toBe(MAX_QUEUED_FOLLOWUPS - 2);
    expect(afterRemove.some((item) => item.id === targetId)).toBe(false);
  });

  test("extracts assistant Markdown and renders Copy Markdown + Edit & resend actions", () => {
    const turn = makeTurn("turn-copy", "Explain Rust lifetimes", [
      "## Summary",
      "Lifetimes prevent dangling references.",
    ]);
    expect(extractAssistantTurnMarkdown(turn)).toBe(
      "## Summary\n\nLifetimes prevent dangling references.",
    );

    const userHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <UserMessageRow
          text={turn.prompt}
          matches={[]}
          activeMatchIndex={-1}
          onEditAndResend={() => {}}
        />
      </I18nextProvider>,
    );
    expect(userHtml).toContain("copy-user-markdown-button");
    expect(userHtml).toContain("edit-resend-user-turn-button");

    const assistantHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <AssistantMessageRow
          threadId="t-1"
          turn={turn}
          hasPendingInteraction={false}
          canRetry={false}
          retryDisabled={false}
          onRetryTurn={() => {}}
          matches={[]}
          activeMatchIndex={-1}
        />
      </I18nextProvider>,
    );
    expect(assistantHtml).toContain("copy-assistant-markdown-button");
  });
});
