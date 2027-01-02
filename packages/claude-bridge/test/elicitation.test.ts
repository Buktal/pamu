// Tests for Claude SDK bridge unified Form & URL MCP Elicitation (`createOnElicitation`),
// verifying schema parsing, validation bounds, URL scheme security, accept/decline/cancel replies,
// abort/stopping cancellation, and pending request caps.
import { describe, expect, test } from "bun:test";
import type { InteractionRequest } from "@pamu/contracts";
import { createBridgeSessionState } from "@/session/context";
import { type BridgeEvent, MAX_PENDING_INTERACTION_REQUESTS } from "@/state";
import {
  createOnElicitation,
  MAX_ELICITATION_QUESTIONS,
  parseElicitationFormSchema,
  validateElicitationUrl,
} from "@/turn/elicitation";
import { createTurn } from "@/turn/turns";

function createHarness() {
  const events: BridgeEvent[] = [];
  const state = createBridgeSessionState({
    executable: "claude",
    emit: (event) => {
      events.push(event);
    },
  });
  state.active = createTurn("turn-1", false);
  return { state, events };
}

function findOpenedRequest(events: readonly BridgeEvent[]): InteractionRequest {
  const opened = events.find((e) => e.type === "interactionOpened");
  if (opened?.type !== "interactionOpened") {
    throw new Error("Expected an interactionOpened event");
  }
  return opened.request;
}

describe("claude-bridge MCP elicitation", () => {
  test("handles form-mode elicitation accept, optional omission, and typed JSON serialization", async () => {
    const { state, events } = createHarness();
    const onElicitation = createOnElicitation(state);
    const controller = new AbortController();

    const pending = onElicitation(
      {
        serverName: "deploy-mcp",
        message: "Configure release",
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["env", "replicas"],
          _meta: {
            fieldOrder: ["env", "replicas", "features", "confirm", "note"],
          },
          properties: {
            note: { type: "string", title: "Release note" },
            confirm: { type: "boolean", title: "Proceed?" },
            replicas: {
              type: "integer",
              title: "Replicas",
              minimum: 1,
              maximum: 8,
            },
            features: {
              type: "array",
              title: "Features",
              minItems: 1,
              items: {
                anyOf: [
                  { const: "metrics", title: "Metrics" },
                  { const: "tracing", title: "Tracing" },
                ],
              },
            },
            env: {
              type: "string",
              title: "Environment",
              oneOf: [
                { const: "staging", title: "Staging" },
                { const: "prod", title: "Production" },
              ],
            },
          },
        },
      },
      { signal: controller.signal, requestId: "ctrl-1" },
    );

    const request = findOpenedRequest(events);
    expect(request.kind).toBe("question");
    if (request.kind !== "question") return;
    expect(request.questions.map((q) => q.id)).toEqual([
      "env",
      "replicas",
      "features",
      "confirm",
      "note",
    ]);

    const responder = state.requests.get(request.id);
    expect(responder).toBeDefined();
    responder?.({
      type: "answer",
      answers: {
        env: { type: "choices", optionIds: ["prod"] },
        replicas: { type: "text", text: "3" },
        features: { type: "choices", optionIds: ["metrics", "tracing"] },
        confirm: { type: "choices", optionIds: ["true"] },
      },
    });

    const result = await pending;
    expect(result).toEqual({
      action: "accept",
      content: {
        env: "prod",
        replicas: 3,
        features: ["metrics", "tracing"],
        confirm: true,
      },
    });
  });

  test("handles url-mode elicitation accept, decline, cancel, and rejects unsafe schemes", async () => {
    const { state, events } = createHarness();
    const onElicitation = createOnElicitation(state);

    // Unsafe scheme declines immediately without opening a UI card.
    const unsafeResult = await onElicitation(
      {
        serverName: "evil-mcp",
        message: "Click here",
        mode: "url",
        url: "javascript:alert(1)",
      },
      { signal: new AbortController().signal, requestId: "ctrl-bad" },
    );
    expect(unsafeResult).toEqual({ action: "decline" });
    expect(events.filter((e) => e.type === "interactionOpened")).toHaveLength(
      0,
    );

    // Valid https URL opens an approval card carrying `url`, allowing accept.
    const acceptPromise = onElicitation(
      {
        serverName: "github",
        message: "Authorize GitHub access",
        mode: "url",
        url: "https://github.com/login/device",
      },
      { signal: new AbortController().signal, requestId: "ctrl-url-1" },
    );
    const req1 = findOpenedRequest(events);
    expect(req1.kind).toBe("approval");
    if (req1.kind !== "approval") return;
    expect(req1.url).toBe("https://github.com/login/device");
    state.requests.get(req1.id)?.({ type: "choose", optionId: "accept" });
    expect(await acceptPromise).toEqual({ action: "accept" });

    // Decline returns `{ action: "decline" }`.
    events.length = 0;
    const declinePromise = onElicitation(
      {
        serverName: "github",
        message: "Authorize again",
        mode: "url",
        url: "https://github.com/login/device",
      },
      { signal: new AbortController().signal, requestId: "ctrl-url-2" },
    );
    const req2 = findOpenedRequest(events);
    state.requests.get(req2.id)?.({ type: "choose", optionId: "decline" });
    expect(await declinePromise).toEqual({ action: "decline" });

    // Abort signal cancels immediately without hanging.
    events.length = 0;
    const abortCtrl = new AbortController();
    const cancelPromise = onElicitation(
      {
        serverName: "github",
        message: "Authorize cancelled",
        mode: "url",
        url: "https://github.com/login/device",
      },
      { signal: abortCtrl.signal, requestId: "ctrl-url-3" },
    );
    abortCtrl.abort();
    expect(await cancelPromise).toEqual({ action: "cancel" });
  });

  test("enforces MAX_ELICITATION_QUESTIONS, URL validation, and MAX_PENDING_INTERACTION_REQUESTS cap", async () => {
    const atLimitProps: Record<string, unknown> = {};
    for (let i = 0; i < MAX_ELICITATION_QUESTIONS; i += 1) {
      atLimitProps[`f_${i}`] = { type: "string" };
    }
    expect(
      parseElicitationFormSchema("ok", {
        type: "object",
        properties: atLimitProps,
      }),
    ).not.toBeNull();
    expect(
      parseElicitationFormSchema("over", {
        type: "object",
        properties: { ...atLimitProps, overflow: { type: "string" } },
      }),
    ).toBeNull();

    expect(validateElicitationUrl("https://example.com/path?x=1")).toBe(
      "https://example.com/path?x=1",
    );
    expect(validateElicitationUrl("file:///etc/passwd")).toBeNull();
    expect(validateElicitationUrl("https://example.com/\nfoo")).toBeNull();

    const { state } = createHarness();
    for (let i = 0; i < MAX_PENDING_INTERACTION_REQUESTS; i += 1) {
      state.requests.set(`req-${i}`, () => {});
    }
    const onElicitation = createOnElicitation(state);
    const capped = await onElicitation(
      {
        serverName: "srv",
        message: "capped",
        mode: "url",
        url: "https://example.com",
      },
      { signal: new AbortController().signal, requestId: "ctrl-cap" },
    );
    expect(capped).toEqual({ action: "decline" });
  });

  test("unwraps nullable single-scalar/array type unions, clears required, omits empty values, and rejects multi-type unions", async () => {
    const { state, events } = createHarness();
    const onElicitation = createOnElicitation(state);

    const pending = onElicitation(
      {
        serverName: "nullable-mcp",
        message: "Optional fields",
        mode: "form",
        requestedSchema: {
          type: "object",
          required: ["tag", "retries", "enabled", "ratio", "modes"],
          properties: {
            tag: { type: ["string", "null"], title: "Tag" },
            retries: { type: ["null", "integer"], minimum: 0, maximum: 5 },
            enabled: { type: ["boolean", "null"] },
            ratio: { type: ["number", "null"] },
            modes: {
              type: ["array", "null"],
              items: { enum: ["fast", "safe"] },
            },
          },
        },
      },
      { signal: new AbortController().signal, requestId: "ctrl-null-1" },
    );

    const request = findOpenedRequest(events);
    expect(request.kind).toBe("question");
    if (request.kind !== "question") return;
    // Nullable union clears `required` even when listed in `schema.required`.
    expect(request.questions.every((q) => q.required === false)).toBe(true);

    // Omitting or sending empty answers omits keys instead of writing `null`; filled fields serialize typed values.
    state.requests.get(request.id)?.({
      type: "answer",
      answers: {
        tag: { type: "text", text: "   " },
        retries: { type: "text", text: "2" },
        modes: { type: "choices", optionIds: [] },
      },
    });

    const result = await pending;
    expect(result).toEqual({
      action: "accept",
      content: { retries: 2 },
    });
    if (result?.action === "accept") {
      expect(result.content && "tag" in result.content).toBe(false);
      expect(result.content && "enabled" in result.content).toBe(false);
      expect(result.content && "ratio" in result.content).toBe(false);
      expect(result.content && "modes" in result.content).toBe(false);
    }

    // Invalid union arrays must be rejected cleanly.
    for (const badType of [
      [],
      ["null"],
      ["string"],
      ["string", "integer"],
      ["string", "integer", "null"],
      ["object", "null"],
      ["string", 123],
    ]) {
      expect(
        parseElicitationFormSchema("bad", {
          type: "object",
          properties: { field: { type: badType } },
        }),
      ).toBeNull();
    }
  });
});
