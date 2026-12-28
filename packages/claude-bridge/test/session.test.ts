/**
 * Behavioral tests for `ClaudeBridgeSession` via its public `handleCommand` / `close` seam
 * using an injected fake SDK `queryFn` and in-memory `BridgeEvent` collector.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CanUseTool,
  PermissionResult,
  SDKMessage,
  SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import type { TurnInput } from "@pamu/contracts";
import { ClaudeBridgeSession } from "@/session";
import type { ClaudeQueryFn } from "@/session/context";
import {
  type BridgeEvent,
  MAX_PENDING_INTERACTION_REQUESTS,
  MAX_TRACKED_MODELS_PER_QUERY,
} from "@/state";

interface FakeQueryHandle {
  options: Record<string, unknown>;
  prompts: SDKUserMessage[];
  setModels: Array<string | undefined>;
  stoppedTasks: string[];
  aborted: boolean;
  push: (message: SDKMessage) => void;
  end: () => void;
  fail: (error: Error) => void;
}

// Creates a minimal deferred promise controller for synchronizing async test steps.
function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// Builds a default TurnInput with optional overrides for session tests.
function makeTurnInput(overrides: Partial<TurnInput> = {}): TurnInput {
  return {
    prompt: "hello",
    attachments: [],
    references: [],
    skills: [],
    handoffContext: null,
    permissionMode: "ask",
    modelId: "claude-sonnet-4-6",
    reasoningEffort: "medium",
    ...overrides,
  };
}

// Waits until `predicate` returns true or fails after a bounded polling window.
async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// Creates a controllable fake SDK query factory capturing every spawned query handle.
function createFakeQueryFactory() {
  const handles: FakeQueryHandle[] = [];
  const queryFn: ClaudeQueryFn = (params) => {
    const options = (params.options ?? {}) as Record<string, unknown>;
    const queue: Array<
      | { kind: "msg"; value: SDKMessage }
      | { kind: "err"; value: Error }
      | { kind: "end" }
    > = [];
    let waiter: (() => void) | undefined;
    const wake = () => {
      const fn = waiter;
      waiter = undefined;
      fn?.();
    };
    const abort = options.abortController as AbortController | undefined;
    const handle: FakeQueryHandle = {
      options,
      prompts: [],
      setModels: [],
      stoppedTasks: [],
      aborted: false,
      push(message) {
        queue.push({ kind: "msg", value: message });
        wake();
      },
      end() {
        queue.push({ kind: "end" });
        wake();
      },
      fail(error) {
        queue.push({ kind: "err", value: error });
        wake();
      },
    };
    handles.push(handle);
    abort?.signal.addEventListener(
      "abort",
      () => {
        handle.aborted = true;
        handle.end();
      },
      { once: true },
    );
    void (async () => {
      if (typeof params.prompt !== "string") {
        for await (const msg of params.prompt) {
          handle.prompts.push(msg);
        }
      }
    })();

    return {
      async setModel(modelId?: string) {
        handle.setModels.push(modelId);
      },
      async stopTask(taskId: string) {
        handle.stoppedTasks.push(taskId);
      },
      async supportedModels() {
        return [];
      },
      async supportedCommands() {
        return [];
      },
      async *[Symbol.asyncIterator]() {
        while (true) {
          const item = queue.shift();
          if (!item) {
            await new Promise<void>((resolve) => {
              waiter = resolve;
            });
            continue;
          }
          if (item.kind === "end") return;
          if (item.kind === "err") throw item.value;
          yield item.value;
        }
      },
    };
  };
  return { handles, queryFn };
}

describe("ClaudeBridgeSession", () => {
  test("reuses one query across two turns and diffs cumulative modelUsage without double counting", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (ev) => events.push(ev),
      queryFn,
    });
    try {
      await session.handleCommand({
        type: "initSession",
        permissionMode: "ask",
        modelId: "claude-sonnet-4-6",
      });
      await session.handleCommand({
        type: "start",
        turnId: "t1",
        input: makeTurnInput({ prompt: "first" }),
      });
      expect(handles).toHaveLength(1);
      handles[0]?.push({
        type: "system",
        subtype: "init",
        session_id: "sess-1",
      } as never);
      handles[0]?.push({
        type: "stream_event",
        parent_tool_use_id: null,
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Hello " },
        },
      } as never);
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "",
        duration_ms: 500,
        usage: {},
        modelUsage: {
          "claude-sonnet-4-6": {
            inputTokens: 100,
            outputTokens: 40,
            costUSD: 0.01,
          },
        },
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "t1"),
        "turn 1 finish",
      );

      await session.handleCommand({
        type: "start",
        turnId: "t2",
        input: makeTurnInput({ prompt: "second" }),
      });
      expect(handles).toHaveLength(1);
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Second reply",
        duration_ms: 300,
        usage: {},
        modelUsage: {
          "claude-sonnet-4-6": {
            inputTokens: 180,
            outputTokens: 90,
            costUSD: 0.025,
          },
        },
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "t2"),
        "turn 2 finish",
      );

      expect(
        events.some(
          (ev) => ev.type === "sessionBound" && ev.nativeSessionId === "sess-1",
        ),
      ).toBe(true);
      expect(
        events.some((ev) => ev.type === "turnStarted" && ev.turnId === "t1"),
      ).toBe(true);
      expect(
        events.some((ev) => ev.type === "textDelta" && ev.text === "Hello "),
      ).toBe(true);
      const usages = events.filter(
        (ev): ev is Extract<BridgeEvent, { type: "turnUsageRecorded" }> =>
          ev.type === "turnUsageRecorded",
      );
      expect(usages).toHaveLength(2);
      expect(usages[0]?.usage.inputTokens).toBe(100);
      expect(usages[0]?.usage.outputTokens).toBe(40);
      expect(usages[1]?.usage.inputTokens).toBe(80);
      expect(usages[1]?.usage.outputTokens).toBe(50);
    } finally {
      await session.close();
    }
  });

  test("exiting idle query during Turn 2 attachment prep does not fail Turn 2", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "pamu-bridge-race-"));
    const pngPath = join(tempDir, "pixel.png");
    writeFileSync(
      pngPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      ),
    );
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      cwd: tempDir,
      emit: (ev) => events.push(ev),
      queryFn,
    });
    try {
      await session.handleCommand({
        type: "start",
        turnId: "t1",
        input: makeTurnInput({ prompt: "turn 1" }),
      });
      handles[0]?.push({
        type: "system",
        subtype: "init",
        session_id: "sess-race",
      } as never);
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        usage: {},
        modelUsage: {},
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "t1"),
        "turn 1 completion",
      );

      // Kick off Turn 2 with an attachment read and exit the idle query concurrently.
      const startTurn2 = session.handleCommand({
        type: "start",
        turnId: "t2",
        input: makeTurnInput({
          prompt: "with image",
          attachments: [
            {
              id: "att-1",
              fileName: "pixel.png",
              mimeType: "image/png",
              sizeBytes: 68,
              source: "picker",
              delivery: "inline_image",
              claimedPath: pngPath,
              thumbnailDataUrl: null,
            },
          ],
        }),
      });
      handles[0]?.end();
      await startTurn2;
      await waitFor(() => handles.length === 2, "fresh query for turn 2");
      expect(handles[1]?.options.resume).toBe("sess-race");
      handles[1]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok-2",
        usage: {},
        modelUsage: {},
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "t2"),
        "turn 2 completion",
      );
      const t2Finished = events.filter(
        (ev): ev is Extract<BridgeEvent, { type: "turnFinished" }> =>
          ev.type === "turnFinished" && ev.turnId === "t2",
      );
      expect(t2Finished).toHaveLength(1);
      expect(t2Finished[0]?.status).toBe("completed");
    } finally {
      await session.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("compact reconciles model hot-switch and permission-mode query restart", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (ev) => events.push(ev),
      queryFn,
    });
    try {
      await session.handleCommand({
        type: "start",
        turnId: "t1",
        input: makeTurnInput({
          permissionMode: "ask",
          modelId: "claude-sonnet-4-6",
        }),
      });
      handles[0]?.push({
        type: "system",
        subtype: "init",
        session_id: "sess-compact",
      } as never);
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        usage: {},
        modelUsage: {},
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "t1"),
        "turn 1 finish",
      );

      // Model-only update hot-switches the existing idle query in place.
      await session.handleCommand({
        type: "initSession",
        modelId: "claude-opus-4-6",
      });
      await session.handleCommand({
        type: "compact",
        turnId: "c1",
        customInstructions: null,
      });
      expect(handles).toHaveLength(1);
      expect(handles[0]?.setModels).toEqual(["claude-opus-4-6"]);
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Compact summary 1",
        usage: {},
        modelUsage: {},
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "c1"),
        "compact 1 finish",
      );

      // Permission-mode change closes the idle query and opens a fresh resumed query.
      await session.handleCommand({
        type: "initSession",
        permissionMode: "auto_edit",
      });
      await session.handleCommand({
        type: "compact",
        turnId: "c2",
        customInstructions: "keep decisions",
      });
      expect(handles).toHaveLength(2);
      expect(handles[0]?.aborted).toBe(true);
      expect(handles[1]?.options.permissionMode).toBe("acceptEdits");
      expect(handles[1]?.options.resume).toBe("sess-compact");
      handles[1]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "Compact summary 2",
        usage: {},
        modelUsage: {},
      } as never);
      await waitFor(
        () =>
          events.some((ev) => ev.type === "turnFinished" && ev.turnId === "c2"),
        "compact 2 finish",
      );

      const c2Events = events
        .filter((ev) => "turnId" in ev && ev.turnId === "c2")
        .map((ev) => ev.type);
      expect(c2Events.indexOf("compactionStarted")).toBeGreaterThanOrEqual(0);
      expect(c2Events.indexOf("compactionCompleted")).toBeGreaterThan(
        c2Events.indexOf("compactionStarted"),
      );
      expect(c2Events.indexOf("turnFinished")).toBeGreaterThan(
        c2Events.indexOf("compactionCompleted"),
      );
    } finally {
      await session.close();
    }
  });

  test("handles respond, interrupt, cancelSubagent, and shutdown lifecycle", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (ev) => events.push(ev),
      queryFn,
    });
    await session.handleCommand({
      type: "start",
      turnId: "t-ctrl",
      input: makeTurnInput(),
    });
    const canUseTool = handles[0]?.options.canUseTool as CanUseTool;
    const approvalPromise = canUseTool(
      "Bash",
      { command: "echo hi" },
      {
        signal: new AbortController().signal,
        toolUseID: "tu-1",
        requestId: "r-1",
      },
    );
    await waitFor(
      () => events.some((ev) => ev.type === "interactionOpened"),
      "approval opened",
    );
    const opened = events.find(
      (ev): ev is Extract<BridgeEvent, { type: "interactionOpened" }> =>
        ev.type === "interactionOpened",
    );
    await session.handleCommand({
      type: "respond",
      requestId: opened?.request.id ?? "",
      reply: { type: "choose", optionId: "allow" },
    });
    const approvalResult = await approvalPromise;
    expect(approvalResult).not.toBeNull();
    expect(approvalResult?.behavior).toBe("allow");

    handles[0]?.push({
      type: "system",
      subtype: "task_started",
      task_id: "sub-task-1",
      tool_use_id: "tool-sub-1",
      description: "worker",
      uuid: "u-s1",
      session_id: "sess-ctrl",
    } as never);
    await waitFor(
      () => events.some((ev) => ev.type === "subagentLifecycle"),
      "subagent started",
    );
    await session.handleCommand({
      type: "cancelSubagent",
      nativeSubagentId: "tool-sub-1",
    });
    expect(handles[0]?.stoppedTasks).toEqual(["sub-task-1"]);

    await session.handleCommand({ type: "interrupt", turnId: "t-ctrl" });
    await waitFor(
      () =>
        events.some(
          (ev) => ev.type === "turnFinished" && ev.turnId === "t-ctrl",
        ),
      "interrupt finish",
    );
    const finished = events.find(
      (ev): ev is Extract<BridgeEvent, { type: "turnFinished" }> =>
        ev.type === "turnFinished" && ev.turnId === "t-ctrl",
    );
    expect(finished?.status).toBe("interrupted");

    expect(session.isClosing()).toBe(false);
    await session.handleCommand({ type: "shutdown" });
    expect(session.isClosing()).toBe(true);
    await session.close();
  });

  test("caps concurrent pending interaction requests at MAX_PENDING_INTERACTION_REQUESTS and dismisses on close", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (ev) => events.push(ev),
      queryFn,
    });
    await session.handleCommand({
      type: "start",
      turnId: "t-cap",
      input: makeTurnInput(),
    });
    const canUseTool = handles[0]?.options.canUseTool as CanUseTool;
    const pending: Array<Promise<PermissionResult | null>> = [];
    const controller = new AbortController();
    for (let i = 0; i < MAX_PENDING_INTERACTION_REQUESTS; i += 1) {
      pending.push(
        canUseTool(
          "Bash",
          { command: `echo ${i}` },
          {
            signal: controller.signal,
            toolUseID: `tu-${i}`,
            requestId: `r-${i}`,
          },
        ),
      );
    }
    await waitFor(
      () =>
        events.filter((ev) => ev.type === "interactionOpened").length ===
        MAX_PENDING_INTERACTION_REQUESTS,
      "64 opened interactions",
    );

    const overflow = await canUseTool(
      "Bash",
      { command: "echo overflow" },
      { signal: controller.signal, toolUseID: "tu-over", requestId: "r-over" },
    );
    expect(overflow).not.toBeNull();
    expect(overflow?.behavior).toBe("deny");
    expect(events.filter((ev) => ev.type === "interactionOpened").length).toBe(
      MAX_PENDING_INTERACTION_REQUESTS,
    );

    const closedGate = createDeferred<void>();
    void session.close().then(() => closedGate.resolve());
    const results = await Promise.all(pending);
    await closedGate.promise;
    expect(results.every((r) => r?.behavior === "deny")).toBe(true);
    expect(events.filter((ev) => ev.type === "interactionClosed").length).toBe(
      MAX_PENDING_INTERACTION_REQUESTS,
    );
  });

  test("bounds per-query modelUsage snapshots at MAX_TRACKED_MODELS_PER_QUERY via LRU eviction", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      emit: (ev) => events.push(ev),
      queryFn,
    });
    const runResult = async (
      turnId: string,
      modelId: string,
      total: number,
    ) => {
      await session.handleCommand({
        type: "start",
        turnId,
        input: makeTurnInput({ modelId: "claude-sonnet-4-6" }),
      });
      await waitFor(() => handles.length === 1, "spawned query");
      handles[0]?.push({
        type: "result",
        subtype: "success",
        is_error: false,
        result: "ok",
        duration_ms: 10,
        duration_api_ms: 10,
        num_turns: 1,
        total_cost_usd: 0,
        permission_denials: [],
        session_id: "sess-lru",
        uuid: "00000000-0000-0000-0000-000000000099",
        usage: {
          input_tokens: total,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
        modelUsage: {
          [modelId]: {
            inputTokens: total,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
            webSearchRequests: 0,
            costUSD: 0,
            contextWindow: 200_000,
            maxOutputTokens: 8_192,
          },
        },
      } as never);
      await waitFor(
        () =>
          events.some((e) => e.type === "turnFinished" && e.turnId === turnId),
        `turnFinished ${turnId}`,
      );
      const usageEvent = events.find(
        (e) => e.type === "turnUsageRecorded" && e.turnId === turnId,
      );
      return usageEvent && usageEvent.type === "turnUsageRecorded"
        ? usageEvent.usage.inputTokens
        : null;
    };

    try {
      // Seed exact capacity (`MAX_TRACKED_MODELS_PER_QUERY = 32`).
      for (let i = 0; i < MAX_TRACKED_MODELS_PER_QUERY; i += 1) {
        expect(await runResult(`m-${i}`, `model-${i}`, 100)).toBe(100);
      }
      // At bound, model-0 is still retained, so repeating total=150 reports delta 50.
      expect(await runResult("m-0-at-bound", "model-0", 150)).toBe(50);
      // Touching model-0 makes model-1 the LRU victim; adding model-overflow evicts model-1.
      expect(await runResult("m-overflow", "model-overflow", 200)).toBe(200);
      // Evicted model-1 loses its baseline and reports the full cumulative total (120).
      expect(await runResult("m-1-evicted", "model-1", 120)).toBe(120);
    } finally {
      await session.close();
    }
  });

  test("honors instance ctx.env isolation and rejects concurrent start during async prep", async () => {
    const events: BridgeEvent[] = [];
    const { handles, queryFn } = createFakeQueryFactory();
    const session = new ClaudeBridgeSession({
      executable: "/usr/local/bin/claude",
      env: {
        ...process.env,
        PAMU_CLAUDE_SETTING_SOURCES: "project,local",
        PAMU_CLAUDE_DISABLE_BYPASS: "1",
        PAMU_CLAUDE_DISABLE_AUTO: "1",
      },
      emit: (ev) => events.push(ev),
      queryFn,
    });
    try {
      const firstStart = session.handleCommand({
        type: "start",
        turnId: "t-prep-1",
        input: makeTurnInput({ permissionMode: "full_access" }),
      });
      // Immediately queue a second start before the first finishes policy/query prep.
      const secondStart = session.handleCommand({
        type: "start",
        turnId: "t-prep-2",
        input: makeTurnInput({ prompt: "concurrent" }),
      });
      await Promise.all([firstStart, secondStart]);

      expect(handles).toHaveLength(1);
      expect(handles[0]?.options.settingSources).toEqual(["project", "local"]);
      expect(handles[0]?.options.permissionMode).toBe("default");
      expect(
        events.some(
          (ev) => ev.type === "turnFinished" && ev.turnId === "t-prep-2",
        ),
      ).toBe(true);
      expect(
        events.some(
          (ev) =>
            ev.type === "notice" &&
            ev.turnId === "t-prep-1" &&
            ev.notice.kind === "permission_downgraded",
        ),
      ).toBe(true);
    } finally {
      await session.close();
    }
  });
});
