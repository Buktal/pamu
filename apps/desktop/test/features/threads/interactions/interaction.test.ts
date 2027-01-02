/**
 * Unit tests for approval parsing, multi-question validation & verbatim option IDs,
 * duplicate-click guards, stale-error detection, and Escape-to-stop gating.
 */
import { describe, expect, test } from "bun:test";
import type { InteractionReply, Question } from "@pamu/contracts";
import { CommandFailure } from "@/agent/errors";
import {
  areAllQuestionsAnswered,
  buildQuestionInteractionReply,
  classifyApprovalOptionTone,
  countAnsweredQuestions,
  hasUnsafeShellSyntaxForAllowRule,
  InteractionResponseGuard,
  isQuestionAnswered,
  isStaleInteractionError,
  MAX_CACHED_INTERACTION_DRAFTS,
  type QuestionRequestDraft,
  selectAllowOnceOptionId,
  selectDenyOptionId,
  shouldEscapeDismissApproval,
  shouldFocusApprovalCardOnMount,
  summarizeApprovalRequest,
  toggleQuestionOption,
  updateQuestionText,
  validateQuestionDraft,
} from "@/features/threads/interactions/interactionModel";
import { useQuestionDraftStore } from "@/features/threads/interactions/questionDraftStore";
import {
  isUrlElicitationConfirmOption,
  summarizeUrlElicitationRequest,
} from "@/features/threads/interactions/urlElicitationModel";
import {
  isTurnNotActiveError,
  shouldEscapeTriggerStop,
} from "@/features/threads/useThreadActions";
import { createShortcutRegistry } from "@/lib/shortcuts";

const SAMPLE_QUESTIONS: [Question, Question, Question] = [
  {
    id: "q-env",
    prompt: "Target environment?",
    options: [
      { id: "opt-staging", label: "Staging", description: "Safe test env" },
      { id: "opt-prod", label: "Production", description: null },
    ],
    multiple: false,
    allowsText: true,
    sensitive: false,
    required: true,
  },
  {
    id: "q-checks",
    prompt: "Select checks",
    options: [
      { id: "chk-lint", label: "Lint", description: null },
      { id: "chk-test", label: "Tests", description: null },
    ],
    multiple: true,
    allowsText: false,
    sensitive: false,
    required: true,
  },
  {
    id: "q-secret",
    prompt: "API key",
    options: [],
    multiple: false,
    allowsText: true,
    sensitive: true,
    required: true,
  },
];

describe("summarizeApprovalRequest & classifyApprovalOptionTone", () => {
  test("extracts target command, reason, and impact for Claude Bash JSON payloads", () => {
    const summary = summarizeApprovalRequest(
      "Bash",
      JSON.stringify(
        {
          command: "cargo test --workspace",
          description: "Run all workspace tests",
        },
        null,
        2,
      ),
    );
    expect(summary.impactKind).toBe("command");
    expect(summary.targetSummary).toBe("cargo test --workspace");
    expect(summary.reason).toBe("Run all workspace tests");
    expect(summary.isStructuredJson).toBe(true);
  });

  test("extracts file path and write impact for Write/Edit payloads and plain-text Codex payloads", () => {
    const claudeWrite = summarizeApprovalRequest(
      "Write",
      JSON.stringify({ file_path: "src/app.ts", content: "hello" }),
    );
    expect(claudeWrite.impactKind).toBe("write");
    expect(claudeWrite.targetSummary).toBe("src/app.ts");

    const codexFile = summarizeApprovalRequest(
      "文件修改",
      "Needs write access\nD:\\Project\\Pamu",
    );
    expect(codexFile.impactKind).toBe("write");
    expect(codexFile.reason).toBe("Needs write access");
    expect(codexFile.targetSummary).toBe("D:\\Project\\Pamu");
    expect(codexFile.isStructuredJson).toBe(false);

    const webSearch = summarizeApprovalRequest(
      "WebSearch",
      JSON.stringify({ query: "tauri v2 channel" }),
    );
    expect(webSearch.impactKind).toBe("network");
    expect(webSearch.targetSummary).toBe("tauri v2 channel");

    const readFile = summarizeApprovalRequest(
      "read_file",
      JSON.stringify({ path: "README.md" }),
    );
    expect(readFile.impactKind).toBe("read");
    expect(readFile.targetSummary).toBe("README.md");
  });

  test("classifies approval option tones without altering option IDs", () => {
    expect(
      classifyApprovalOptionTone({
        id: "native-allow-once",
        label: "允许一次",
        description: null,
      }),
    ).toBe("approve");
    expect(
      classifyApprovalOptionTone({
        id: "decline",
        label: "拒绝",
        description: null,
      }),
    ).toBe("deny");
    expect(
      classifyApprovalOptionTone({
        id: "custom-mode",
        label: "Custom",
        description: null,
      }),
    ).toBe("neutral");
  });
});

describe("multi-question drafts and verbatim reply building", () => {
  test("validates single-select, multi-select, custom text, and sensitive answers", () => {
    const [qEnv, qChecks, qSecret] = SAMPLE_QUESTIONS;

    let drafts: QuestionRequestDraft = {};
    expect(areAllQuestionsAnswered(SAMPLE_QUESTIONS, drafts)).toBe(false);
    expect(buildQuestionInteractionReply(SAMPLE_QUESTIONS, drafts)).toBeNull();

    // Single-select replaces prior choice; switching to custom text overrides choices.
    drafts = {
      ...drafts,
      [qEnv.id]: toggleQuestionOption(qEnv, drafts[qEnv.id], "opt-staging"),
    };
    drafts = {
      ...drafts,
      [qEnv.id]: toggleQuestionOption(qEnv, drafts[qEnv.id], "opt-prod"),
    };
    expect(drafts[qEnv.id]?.optionIds).toEqual(["opt-prod"]);
    expect(isQuestionAnswered(qEnv, drafts[qEnv.id])).toBe(true);

    // Multi-select toggles options cleanly.
    let checksDraft = toggleQuestionOption(qChecks, undefined, "chk-lint");
    checksDraft = toggleQuestionOption(qChecks, checksDraft, "chk-test");
    expect(checksDraft.optionIds).toEqual(["chk-lint", "chk-test"]);
    checksDraft = toggleQuestionOption(qChecks, checksDraft, "chk-lint");
    expect(checksDraft.optionIds).toEqual(["chk-test"]);
    drafts = { ...drafts, [qChecks.id]: checksDraft };

    // Blank sensitive text is rejected; non-empty text completes the form.
    drafts = {
      ...drafts,
      [qSecret.id]: updateQuestionText(qSecret, undefined, "   "),
    };
    expect(countAnsweredQuestions(SAMPLE_QUESTIONS, drafts)).toBe(2);
    expect(areAllQuestionsAnswered(SAMPLE_QUESTIONS, drafts)).toBe(false);

    drafts = {
      ...drafts,
      [qSecret.id]: updateQuestionText(qSecret, drafts[qSecret.id], "tok-99"),
    };
    expect(countAnsweredQuestions(SAMPLE_QUESTIONS, drafts)).toBe(3);
    expect(areAllQuestionsAnswered(SAMPLE_QUESTIONS, drafts)).toBe(true);

    const reply = buildQuestionInteractionReply(SAMPLE_QUESTIONS, drafts);
    expect(reply).toEqual({
      type: "answer",
      answers: {
        "q-env": { type: "choices", optionIds: ["opt-prod"] },
        "q-checks": { type: "choices", optionIds: ["chk-test"] },
        "q-secret": { type: "text", text: "tok-99" },
      },
    });

    // Entering custom text on a question that allowsText emits a text answer and clears prior choices.
    drafts = {
      ...drafts,
      [qEnv.id]: updateQuestionText(qEnv, drafts[qEnv.id], "canary-eu"),
    };
    const customReply = buildQuestionInteractionReply(SAMPLE_QUESTIONS, drafts);
    expect(customReply).toEqual({
      type: "answer",
      answers: {
        "q-env": { type: "text", text: "canary-eu" },
        "q-checks": { type: "choices", optionIds: ["chk-test"] },
        "q-secret": { type: "text", text: "tok-99" },
      },
    });

    // Multi-select + allowsText: switching from choices -> custom text -> clicking option starts fresh without resurrecting hidden selections.
    const multiWithText: Question = {
      id: "q-multi-text",
      prompt: "Pick tags or write one",
      options: [
        { id: "a", label: "A", description: null },
        { id: "b", label: "B", description: null },
      ],
      multiple: true,
      allowsText: true,
      sensitive: false,
      required: true,
    };
    let mt = toggleQuestionOption(multiWithText, undefined, "a");
    mt = toggleQuestionOption(multiWithText, mt, "b");
    expect(mt.optionIds).toEqual(["a", "b"]);
    mt = updateQuestionText(multiWithText, mt, "custom-tag");
    expect(mt).toEqual({ mode: "text", optionIds: [], text: "custom-tag" });
    mt = toggleQuestionOption(multiWithText, mt, "a");
    expect(mt).toEqual({ mode: "choices", optionIds: ["a"], text: "" });
  });

  test("validates optional fields, numeric bounds, and multi-select item counts before submission", () => {
    const formQuestions: Question[] = [
      {
        id: "replicas",
        prompt: "Replicas [1..5]",
        options: [],
        multiple: false,
        allowsText: true,
        sensitive: false,
        required: true,
        textFormat: "integer",
        minValue: 1,
        maxValue: 5,
      },
      {
        id: "ratio",
        prompt: "Sample ratio [0..1]",
        options: [],
        multiple: false,
        allowsText: true,
        sensitive: false,
        required: false,
        textFormat: "number",
        minValue: 0,
        maxValue: 1,
      },
      {
        id: "tags",
        prompt: "Tags [select 2..2]",
        options: [
          { id: "a", label: "A", description: null },
          { id: "b", label: "B", description: null },
          { id: "c", label: "C", description: null },
        ],
        multiple: true,
        allowsText: false,
        sensitive: false,
        required: false,
        minItems: 2,
        maxItems: 2,
      },
    ];

    // Invalid integer and out-of-range numeric values surface exact validation issues and block submit.
    expect(
      validateQuestionDraft(formQuestions[0] as Question, {
        mode: "text",
        optionIds: [],
        text: "2.5",
      }),
    ).toEqual({ key: "thread.questionValidationInteger" });
    expect(
      validateQuestionDraft(formQuestions[0] as Question, {
        mode: "text",
        optionIds: [],
        text: "9",
      }),
    ).toEqual({ key: "thread.questionValidationMaxValue", params: { max: 5 } });
    expect(
      validateQuestionDraft(formQuestions[1] as Question, {
        mode: "text",
        optionIds: [],
        text: "not-a-number",
      }),
    ).toEqual({ key: "thread.questionValidationNumber" });
    expect(
      validateQuestionDraft(formQuestions[2] as Question, {
        mode: "choices",
        optionIds: ["a"],
        text: "",
      }),
    ).toEqual({ key: "thread.questionValidationMinItems", params: { min: 2 } });

    // Optional fields omitted cleanly pass validation and are omitted from the submitted reply.
    const minimalValid: QuestionRequestDraft = {
      replicas: { mode: "text", optionIds: [], text: "3" },
    };
    expect(areAllQuestionsAnswered(formQuestions, minimalValid)).toBe(true);
    expect(buildQuestionInteractionReply(formQuestions, minimalValid)).toEqual({
      type: "answer",
      answers: {
        replicas: { type: "text", text: "3" },
      },
    });
  });
});

describe("useQuestionDraftStore bounded LRU and background pruning", () => {
  test("caps drafts at 20, evicts oldest on 21st, and prunes closed drafts per thread", () => {
    const store = useQuestionDraftStore.getState();
    for (let i = 1; i <= MAX_CACHED_INTERACTION_DRAFTS; i += 1) {
      store.setQuestionDraft("thread-a", `req-${i}`, {
        q1: { mode: "text", optionIds: [], text: `ans-${i}` },
      });
    }
    expect(Object.keys(useQuestionDraftStore.getState().drafts)).toHaveLength(
      MAX_CACHED_INTERACTION_DRAFTS,
    );

    store.setQuestionDraft(
      "thread-b",
      `req-${MAX_CACHED_INTERACTION_DRAFTS + 1}`,
      {
        q1: { mode: "text", optionIds: [], text: "ans-21" },
      },
    );
    let drafts = useQuestionDraftStore.getState().drafts;
    expect(Object.keys(drafts)).toHaveLength(MAX_CACHED_INTERACTION_DRAFTS);
    expect(drafts["req-1"]).toBeUndefined();
    expect(drafts[`req-${MAX_CACHED_INTERACTION_DRAFTS + 1}`]?.threadId).toBe(
      "thread-b",
    );

    // Pruning thread-a with only req-20 open removes closed thread-a drafts while keeping thread-b untouched.
    store.pruneThreadClosedDrafts("thread-a", ["req-20"]);
    drafts = useQuestionDraftStore.getState().drafts;
    expect(drafts["req-20"]).toBeDefined();
    expect(drafts["req-2"]).toBeUndefined();
    expect(drafts[`req-${MAX_CACHED_INTERACTION_DRAFTS + 1}`]).toBeDefined();

    for (const id of Object.keys(drafts)) {
      store.clearQuestionDraft(id);
    }
    expect(Object.keys(useQuestionDraftStore.getState().drafts)).toHaveLength(
      0,
    );
  });
});

describe("InteractionResponseGuard & stale-error classification", () => {
  test("blocks rapid duplicate clicks per requestId and enforces bounded capacity", () => {
    const guard = new InteractionResponseGuard(MAX_CACHED_INTERACTION_DRAFTS);
    expect(guard.begin("req-1")).toBe(true);
    expect(guard.begin("req-1")).toBe(false);
    expect(guard.isPending("req-1")).toBe(true);
    guard.finish("req-1");
    expect(guard.isPending("req-1")).toBe(false);
    expect(guard.begin("req-1")).toBe(true);
    guard.finish("req-1");

    // Exact 20/21 boundary eviction keeps map strictly bounded.
    for (
      let index = 1;
      index <= MAX_CACHED_INTERACTION_DRAFTS + 1;
      index += 1
    ) {
      expect(guard.begin(`req-${index}`)).toBe(true);
    }
    expect(guard.size()).toBe(MAX_CACHED_INTERACTION_DRAFTS);
    expect(guard.isPending("req-1")).toBe(false);
    expect(guard.isPending(`req-${MAX_CACHED_INTERACTION_DRAFTS + 1}`)).toBe(
      true,
    );
  });

  test("identifies structured RequestClosed and TurnNotActive CommandFailure errors", () => {
    expect(
      isStaleInteractionError(
        new CommandFailure({
          code: "request_closed",
          errorId: "123e4567-e89b-12d3-a456-426614174000",
          message: "交互请求已经关闭或不存在",
        }),
      ),
    ).toBe(true);
    expect(isStaleInteractionError(new Error("交互请求已经关闭或不存在"))).toBe(
      false,
    );
    expect(isStaleInteractionError("网络超时")).toBe(false);
    expect(
      isTurnNotActiveError(
        new CommandFailure({
          code: "turn_not_active",
          errorId: "123e4567-e89b-12d3-a456-426614174000",
          message: "轮次已经结束或不存在",
        }),
      ),
    ).toBe(true);
    expect(isTurnNotActiveError(new Error("轮次已经结束或不存在"))).toBe(false);
  });
});

describe("shouldEscapeTriggerStop", () => {
  test("triggers only when an interruptible turn is active with no overlays, search, IME, or pending interactions", () => {
    const base = {
      defaultPrevented: false,
      isComposing: false,
      blockingModalOpen: false,
      searchOpen: false,
      hasPendingInteraction: false,
      hasInterruptibleTurn: true,
      composedPath: [] as EventTarget[],
    };
    expect(shouldEscapeTriggerStop(base)).toBe(true);
    expect(shouldEscapeTriggerStop({ ...base, isComposing: true })).toBe(false);
    expect(shouldEscapeTriggerStop({ ...base, defaultPrevented: true })).toBe(
      false,
    );
    expect(shouldEscapeTriggerStop({ ...base, blockingModalOpen: true })).toBe(
      false,
    );
    expect(shouldEscapeTriggerStop({ ...base, searchOpen: true })).toBe(false);
    expect(
      shouldEscapeTriggerStop({ ...base, hasPendingInteraction: true }),
    ).toBe(false);
    expect(
      shouldEscapeTriggerStop({ ...base, hasInterruptibleTurn: false }),
    ).toBe(false);

    const popoverNode = {
      dataset: { slot: "popover-content" },
    } as unknown as EventTarget;
    expect(
      shouldEscapeTriggerStop({ ...base, composedPath: [popoverNode] }),
    ).toBe(false);

    const dockNode = {
      dataset: { interactionDock: "true" },
    } as unknown as EventTarget;
    expect(shouldEscapeTriggerStop({ ...base, composedPath: [dockNode] })).toBe(
      false,
    );
  });
});

describe("InteractionDock compact layout", () => {
  test("uses compact padding when mounted inside right-pane SideChat", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { InteractionDock } = await import(
      "@/features/threads/interactions/InteractionDock"
    );
    const req = {
      id: "req-compact-1",
      turnId: "turn-1",
      kind: "approval" as const,
      title: "Run check",
      detail: "echo ok",
      options: [{ id: "allow", label: "Allow", description: null }],
    };
    const compactHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(InteractionDock, {
          threadId: "side-1",
          requests: [req],
          snapshotHydrated: true,
          compact: true,
        }),
      ),
    );
    const defaultHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(InteractionDock, {
          threadId: "main-1",
          requests: [req],
          snapshotHydrated: true,
        }),
      ),
    );
    expect(compactHtml).toContain("px-2.5 pb-2.5");
    expect(defaultHtml).toContain("px-6 pb-4");
  });

  test("renders URL-mode elicitation open-link control and redacted hidden-field count disclosure", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { InteractionDock } = await import(
      "@/features/threads/interactions/InteractionDock"
    );
    const urlAndRedactedReq = {
      id: "req-elicit-url-1",
      turnId: "turn-1",
      kind: "approval" as const,
      title: "MCP confirmation (github)",
      detail: "Authorize access\nhttps://github.com/login/device",
      url: "https://github.com/login/device",
      redactedFieldCount: 2,
      generationId: "gen-1",
      actionId: "act-1",
      options: [
        {
          id: "accept",
          label: "Allow",
          description: null,
          kind: "allowOnce" as const,
        },
        {
          id: "decline",
          label: "Decline",
          description: null,
          kind: "denyOnce" as const,
        },
      ],
    };
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(InteractionDock, {
          threadId: "thread-elicit-1",
          requests: [urlAndRedactedReq],
          snapshotHydrated: true,
        }),
      ),
    );
    expect(html).toContain('data-testid="approval-open-url-button"');
    expect(html).toContain('data-testid="approval-redacted-fields-notice"');
    expect(html).toContain("2");
  });

  test("renders 3-line URL elicitation message, parsed host, and full URL without expanding raw details", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { InteractionDock } = await import(
      "@/features/threads/interactions/InteractionDock"
    );

    const prevLang = i18n.language;
    await i18n.changeLanguage("en-US");
    try {
      const url = "https://github.com/login/device?user_code=ABCD-1234";
      const req = {
        id: "req-elicit-multiline-1",
        turnId: "turn-2",
        kind: "approval" as const,
        title: "MCP confirmation (github)",
        detail: [
          "Line 1: Sign in to your GitHub account.",
          "Line 2: Enter verification code ABCD-1234.",
          "Line 3: Return here and confirm access.",
          url,
        ].join("\n"),
        url,
        redactedFieldCount: 0,
        options: [
          {
            id: "accept",
            label: "Allow",
            description: null,
            kind: "allowOnce" as const,
          },
          {
            id: "decline",
            label: "Decline",
            description: null,
            kind: "denyOnce" as const,
          },
        ],
      };

      const html = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(InteractionDock, {
            threadId: "thread-elicit-multiline",
            requests: [req],
            snapshotHydrated: true,
          }),
        ),
      );

      expect(html).toContain("External confirmation required");
      expect(html).toContain("github");
      expect(html).toContain("Line 1: Sign in to your GitHub account.");
      expect(html).toContain("Line 2: Enter verification code ABCD-1234.");
      expect(html).toContain("Line 3: Return here and confirm access.");
      expect(html).toContain('data-testid="url-elicitation-host"');
      expect(html).toContain("https://github.com");
      expect(html).toContain('data-testid="url-elicitation-url"');
      expect(html).toContain(url.replace("&", "&amp;"));
      expect(html).toContain('data-testid="approval-open-url-button"');
      expect(html).not.toContain("Tool approval required");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });

  test("localizes URL elicitation header and action labels in Chinese locale", async () => {
    const { createElement } = await import("react");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { InteractionDock } = await import(
      "@/features/threads/interactions/InteractionDock"
    );

    const prevLang = i18n.language;
    await i18n.changeLanguage("zh-CN");
    try {
      const req = {
        id: "req-elicit-zh-1",
        turnId: "turn-3",
        kind: "approval" as const,
        title: "MCP confirmation (linear)",
        detail: "请在浏览器中完成授权\nhttps://linear.app/oauth/authorize",
        url: "https://linear.app/oauth/authorize",
        redactedFieldCount: 0,
        options: [
          {
            id: "accept",
            label: "Allow",
            description: null,
            kind: "allowOnce" as const,
          },
          {
            id: "decline",
            label: "Decline",
            description: null,
            kind: "denyOnce" as const,
          },
        ],
      };

      const html = renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(InteractionDock, {
            threadId: "thread-elicit-zh",
            requests: [req],
            snapshotHydrated: true,
          }),
        ),
      );

      expect(html).toContain("需要外部确认");
      expect(html).toContain("linear");
      expect(html).toContain("打开链接");
      expect(html).toContain("确认继续");
      expect(html).toContain("拒绝");
      expect(html).not.toContain("需要工具审批");
      expect(html).not.toContain("Tool approval required");
      expect(html).not.toContain(">Allow<");
      expect(html).not.toContain(">Decline<");
    } finally {
      await i18n.changeLanguage(prevLang);
    }
  });
});

describe("URL elicitation summary and two-step key-1 guard", () => {
  test("preserves multi-line messages while stripping only a trailing duplicate URL line", () => {
    const url = "https://auth.example.com:8443/device?code=99";
    const summary = summarizeUrlElicitationRequest(
      `Step 1\nStep 2\nStep 3\n${url}`,
      url,
    );
    expect(summary.host).toBe("auth.example.com:8443");
    expect(summary.origin).toBe("https://auth.example.com:8443");
    expect(summary.url).toBe(url);
    expect(summary.message).toBe("Step 1\nStep 2\nStep 3");

    const urlOnly = summarizeUrlElicitationRequest(url, url);
    expect(urlOnly.message).toBeNull();
    expect(urlOnly.rawDetail).toBe(url);

    expect(
      isUrlElicitationConfirmOption({
        id: "accept",
        label: "Allow",
        description: null,
        kind: "allowOnce",
      }),
    ).toBe(true);
    expect(
      isUrlElicitationConfirmOption({
        id: "decline",
        label: "Decline",
        description: null,
        kind: "denyOnce",
      }),
    ).toBe(false);
  });

  test("blocks key 1 before opening the URL, unlocks key 1 after opening, and keeps Escape and direct click working", async () => {
    const { act, createElement } = await import("react");
    const { createRoot } = await import("react-dom/client");
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const { ApprovalInteractionCard } = await import(
      "@/features/threads/interactions/ApprovalInteractionCard"
    );
    const { installTestTransports } = await import(
      "#test/support/transportHarness"
    );

    interface MiniElement {
      nodeType: number;
      tagName: string;
      nodeName: string;
      ownerDocument: MiniDocument;
      parentNode: MiniElement | null;
      childNodes: MiniElement[];
      attrs: Map<string, string>;
      textContent: string;
      style: Record<string, string>;
      firstChild: MiniElement | null;
      lastChild: MiniElement | null;
      focusedCount: number;
      setAttribute: (name: string, value: string) => void;
      removeAttribute: (name: string) => void;
      getAttribute: (name: string) => string | null;
      appendChild: (child: MiniElement) => MiniElement;
      removeChild: (child: MiniElement) => MiniElement;
      insertBefore: (
        child: MiniElement,
        ref: MiniElement | null,
      ) => MiniElement;
      addEventListener: () => void;
      removeEventListener: () => void;
      focus: () => void;
      closest: (selector: string) => MiniElement | null;
    }

    interface MiniDocument {
      nodeType: number;
      defaultView: null;
      body: MiniElement;
      activeElement: MiniElement | null;
      createElement: (tag: string) => MiniElement;
      createElementNS: (_ns: string, tag: string) => MiniElement;
      createTextNode: (text: string) => MiniElement;
      addEventListener: () => void;
      removeEventListener: () => void;
    }

    const FakeHTMLElement = class {};

    const createMiniEl = (tag: string, doc: MiniDocument): MiniElement => {
      const el: MiniElement = Object.assign(
        Object.create(FakeHTMLElement.prototype) as MiniElement,
        {
          nodeType: tag === "#text" ? 3 : 1,
          tagName: tag.toUpperCase(),
          nodeName: tag.toUpperCase(),
          ownerDocument: doc,
          parentNode: null as MiniElement | null,
          childNodes: [] as MiniElement[],
          attrs: new Map<string, string>(),
          textContent: "",
          style: {},
          get firstChild() {
            return this.childNodes[0] ?? null;
          },
          get lastChild() {
            return this.childNodes[this.childNodes.length - 1] ?? null;
          },
          focusedCount: 0,
          setAttribute(name: string, value: string) {
            this.attrs.set(name, String(value));
          },
          removeAttribute(name: string) {
            this.attrs.delete(name);
          },
          getAttribute(name: string) {
            return this.attrs.get(name) ?? null;
          },
          appendChild(child: MiniElement) {
            child.parentNode = this;
            this.childNodes.push(child);
            return child;
          },
          removeChild(child: MiniElement) {
            const idx = this.childNodes.indexOf(child);
            if (idx >= 0) this.childNodes.splice(idx, 1);
            child.parentNode = null;
            return child;
          },
          insertBefore(child: MiniElement, ref: MiniElement | null) {
            child.parentNode = this;
            const idx = ref ? this.childNodes.indexOf(ref) : -1;
            if (idx >= 0) {
              this.childNodes.splice(idx, 0, child);
            } else {
              this.childNodes.push(child);
            }
            return child;
          },
          addEventListener() {},
          removeEventListener() {},
          focus() {
            this.focusedCount += 1;
            doc.activeElement = this;
          },
          closest(selector: string) {
            let cursor: MiniElement | null = this;
            while (cursor) {
              if (
                selector === '[data-approval-options="true"]' &&
                cursor.getAttribute("data-approval-options") === "true"
              ) {
                return cursor;
              }
              cursor = cursor.parentNode;
            }
            return null;
          },
        },
      );
      return el;
    };

    const findElement = (
      rootNode: MiniElement,
      predicate: (node: MiniElement) => boolean,
    ): MiniElement | null => {
      if (predicate(rootNode)) return rootNode;
      for (const child of rootNode.childNodes) {
        const hit = findElement(child, predicate);
        if (hit) return hit;
      }
      return null;
    };

    const getReactProps = (node: MiniElement): Record<string, unknown> => {
      const key = Object.keys(node).find((k) => k.startsWith("__reactProps$"));
      if (!key) return {};
      return (
        ((node as unknown as Record<string, unknown>)[key] as Record<
          string,
          unknown
        >) ?? {}
      );
    };

    const miniDoc: MiniDocument = {
      nodeType: 9,
      defaultView: null,
      body: null as unknown as MiniElement,
      activeElement: null,
      createElement(tag: string) {
        return createMiniEl(tag, miniDoc);
      },
      createElementNS(_ns: string, tag: string) {
        return createMiniEl(tag, miniDoc);
      },
      createTextNode(text: string) {
        const node = createMiniEl("#text", miniDoc);
        node.textContent = text;
        return node;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    miniDoc.body = createMiniEl("body", miniDoc);
    const container = createMiniEl("div", miniDoc);
    miniDoc.body.appendChild(container);

    const originalDocumentDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    const originalWindowDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "window",
    );
    const originalHTMLElementDesc = Object.getOwnPropertyDescriptor(
      globalThis,
      "HTMLElement",
    );
    const originalActEnv = (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT;
    const openedUrls: string[] = [];
    const replies: InteractionReply[] = [];
    const restoreTransports = installTestTransports({
      shell: {
        openExternalUrl: async (url: string) => {
          openedUrls.push(url);
        },
      },
    });

    Object.defineProperty(globalThis, "HTMLElement", {
      value: FakeHTMLElement,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: miniDoc,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        document: miniDoc,
        event: undefined,
        HTMLElement: FakeHTMLElement,
        HTMLIFrameElement: class {},
        addEventListener() {},
        removeEventListener() {},
      },
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;

    const root = createRoot(container as unknown as HTMLElement);
    try {
      const req = {
        id: "req-elicit-guard-1",
        turnId: "turn-4",
        kind: "approval" as const,
        title: "MCP confirmation (github)",
        detail: "Verify login\nhttps://github.com/login/device",
        url: "https://github.com/login/device",
        redactedFieldCount: 0,
        options: [
          {
            id: "accept",
            label: "Allow",
            description: null,
            kind: "allowOnce" as const,
          },
          {
            id: "decline",
            label: "Decline",
            description: null,
            kind: "denyOnce" as const,
          },
        ],
      };

      await act(async () => {
        root.render(
          createElement(
            I18nextProvider,
            { i18n },
            createElement(ApprovalInteractionCard, {
              request: req,
              queueCount: 1,
              submitting: false,
              errorMessage: null,
              onRespond: (reply) => {
                replies.push(reply);
              },
            }),
          ),
        );
      });

      const section = findElement(container, (el) => el.tagName === "SECTION");
      const openButton = findElement(
        container,
        (el) => el.getAttribute("data-testid") === "approval-open-url-button",
      );
      const acceptButton = findElement(
        container,
        (el) => el.getAttribute("data-option-id") === "accept",
      );
      expect(section).not.toBeNull();
      expect(openButton).not.toBeNull();
      expect(acceptButton).not.toBeNull();
      expect(section?.getAttribute("data-url-elicitation-opened")).toBe(
        "false",
      );

      // Key "1" before opening the URL must NOT submit "accept".
      const sectionKeyDownBefore = getReactProps(section as MiniElement)
        .onKeyDown as (event: unknown) => void;
      await act(async () => {
        sectionKeyDownBefore({
          key: "1",
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          target: section,
          nativeEvent: { isComposing: false, keyCode: 49 },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(replies).toEqual([]);
      expect(openButton?.focusedCount).toBeGreaterThanOrEqual(1);

      // Escape before opening must still dismiss immediately.
      await act(async () => {
        sectionKeyDownBefore({
          key: "Escape",
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          target: section,
          nativeEvent: { isComposing: false, keyCode: 27 },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(replies).toEqual([{ type: "dismiss" }]);
      replies.length = 0;

      // Direct click on confirm before opening still submits verbatim optionId "accept".
      const acceptClickBefore = getReactProps(acceptButton as MiniElement)
        .onClick as () => void;
      await act(async () => {
        acceptClickBefore();
      });
      expect(replies).toEqual([{ type: "choose", optionId: "accept" }]);
      replies.length = 0;

      // Activating approval-open-url-button opens the URL, updates post-open state, and unlocks key "1".
      const openClick = getReactProps(openButton as MiniElement)
        .onClick as () => void;
      await act(async () => {
        openClick();
      });
      expect(openedUrls).toEqual(["https://github.com/login/device"]);
      expect(section?.getAttribute("data-url-elicitation-opened")).toBe("true");

      const sectionKeyDownAfter = getReactProps(section as MiniElement)
        .onKeyDown as (event: unknown) => void;
      await act(async () => {
        sectionKeyDownAfter({
          key: "1",
          shiftKey: false,
          metaKey: false,
          ctrlKey: false,
          altKey: false,
          target: section,
          nativeEvent: { isComposing: false, keyCode: 49 },
          preventDefault() {},
          stopPropagation() {},
        });
      });
      expect(replies).toEqual([{ type: "choose", optionId: "accept" }]);
    } finally {
      await act(async () => {
        root.unmount();
      });
      restoreTransports();
      if (originalDocumentDesc === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", originalDocumentDesc);
      }
      if (originalWindowDesc === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", originalWindowDesc);
      }
      if (originalHTMLElementDesc === undefined) {
        Reflect.deleteProperty(globalThis, "HTMLElement");
      } else {
        Object.defineProperty(
          globalThis,
          "HTMLElement",
          originalHTMLElementDesc,
        );
      }
      if (originalActEnv === undefined) {
        Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
      } else {
        (
          globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
        ).IS_REACT_ACT_ENVIRONMENT = originalActEnv;
      }
    }
  });
});

describe("approval option selection and shell rule syntax guards", () => {
  test("selects allowOnce/denyOnce fail-closed on typed kinds and enforces word boundaries", () => {
    // denyAlways never satisfies denyOnce, and mixed typed options fail closed to null.
    expect(
      selectDenyOptionId([
        {
          id: "reject",
          label: "Reject always",
          kind: "denyAlways",
          description: null,
        },
        {
          id: "allow",
          label: "Allow always",
          kind: "allowAlways",
          description: null,
        },
      ]),
    ).toBeNull();
    expect(
      selectAllowOnceOptionId([
        {
          id: "allow",
          label: "Allow always",
          kind: "allowAlways",
          description: null,
        },
        { id: "untyped_ok", label: "Allow once", description: null },
      ]),
    ).toBeNull();

    // Substring traps and persistent scopes never match allow-once.
    expect(
      selectAllowOnceOptionId([
        { id: "disapprove", label: "Disapprove command", description: null },
        { id: "allow_forever", label: "Allow forever", description: null },
        { id: "allow_session", label: "允许本会话", description: null },
      ]),
    ).toBeNull();
    expect(
      selectAllowOnceOptionId([
        { id: "allow_item", label: "Allow once", description: null },
      ]),
    ).toBe("allow_item");
  });

  test("rejects unsafe shell syntax for persistent allow rules", () => {
    expect(hasUnsafeShellSyntaxForAllowRule("cargo test --lib")).toBe(false);
    expect(hasUnsafeShellSyntaxForAllowRule("echo $HOME")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("echo $'hi'")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("ls # comment")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("(cargo test)")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("{ echo a; }")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("cmd ^arg")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("FOO=1 sudo ls")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("BAR=2 env rm -rf /tmp/x")).toBe(
      true,
    );
    expect(hasUnsafeShellSyntaxForAllowRule("sh -c 'echo ok'")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("bash -lc 'echo ok'")).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("bash -ce 'echo ok'")).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule("bash --rcfile /tmp/rc -c 'echo ok'"),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule("bash -O extglob -c 'echo ok'"),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule("bash +o errexit -c 'echo ok'"),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule("bash -eo pipefail -c 'echo ok'"),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(
        String.raw`C:\Windows\System32\cmd.exe /c whoami`,
      ),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`.\cmd.exe /c whoami`),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(
        String.raw`"C:\Program Files\PowerShell\7\pwsh.exe" -Command ls`,
      ),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(
        String.raw`FOO=1 C:\Windows\System32\cmd.exe /c whoami`,
      ),
    ).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule('bash -c "echo \\"hi\\""')).toBe(
      true,
    );
    expect(hasUnsafeShellSyntaxForAllowRule("sh script.sh -c")).toBe(false);
    // Round 9: Windows-path backslash-quote ends token only at EOF/whitespace/operator; -o attached options stop scanning.
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`echo "C:\a\"b" && id`),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`echo "C:\a\"b" ; rm -rf /`),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`echo "C:\a\"b" | sh`),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(
        String.raw`echo "C:\a\"b" && echo C:\d\e`,
      ),
    ).toBe(true);
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`bash "C:\a\"b" -c id`),
    ).toBe(false);
    expect(
      hasUnsafeShellSyntaxForAllowRule(String.raw`echo "C:\a\"b" > /tmp/pwn`),
    ).toBe(true);
    expect(hasUnsafeShellSyntaxForAllowRule("bash -onoclobber script.sh")).toBe(
      false,
    );

    const guard = new InteractionResponseGuard(4);
    expect(guard.begin("req-s")).toBe(true);
    guard.markSettled("req-s");
    expect(guard.begin("req-s")).toBe(false);
    guard.pruneClosed(new Set(["req-other"]));
    expect(guard.begin("req-s")).toBe(true);
  });
});

describe("pending approval keyboard focus handoff and safe Escape dismissal", () => {
  function makeMockElement(config: {
    tagName?: string;
    isContentEditable?: boolean;
    selectors?: readonly string[];
  }): Element {
    const matched = new Set(config.selectors ?? []);
    return {
      tagName: config.tagName ?? "DIV",
      isContentEditable: config.isContentEditable ?? false,
      closest: (selector: string) => {
        for (const part of selector.split(",").map((s) => s.trim())) {
          if (matched.has(part)) return {} as Element;
        }
        return null;
      },
    } as unknown as Element;
  }

  test("shouldFocusApprovalCardOnMount transfers focus from exiting thread composer but yields to external inputs and terminals", () => {
    const body = makeMockElement({ tagName: "BODY" });
    expect(shouldFocusApprovalCardOnMount(null, body)).toBe(true);
    expect(shouldFocusApprovalCardOnMount(body, body)).toBe(true);

    const composerEditor = makeMockElement({
      tagName: "DIV",
      isContentEditable: true,
      selectors: [
        '[data-testid="thread-composer-area"]',
        "[contenteditable='true']",
      ],
    });
    expect(shouldFocusApprovalCardOnMount(composerEditor, body)).toBe(true);

    const searchInput = makeMockElement({ tagName: "INPUT" });
    const notesTextarea = makeMockElement({ tagName: "TEXTAREA" });
    const terminalArea = makeMockElement({
      tagName: "DIV",
      selectors: [".xterm"],
    });
    const codeEditor = makeMockElement({
      tagName: "DIV",
      isContentEditable: true,
      selectors: [".cm-editor", "[contenteditable='true']"],
    });
    expect(shouldFocusApprovalCardOnMount(searchInput, body)).toBe(false);
    expect(shouldFocusApprovalCardOnMount(notesTextarea, body)).toBe(false);
    expect(shouldFocusApprovalCardOnMount(terminalArea, body)).toBe(false);
    expect(shouldFocusApprovalCardOnMount(codeEditor, body)).toBe(false);
  });

  test("shouldEscapeDismissApproval allows safe dismissal from thread stage while blocking modals, popovers, IME, and external editors", () => {
    const timelineDiv = makeMockElement({ tagName: "DIV" });
    const externalInput = makeMockElement({ tagName: "INPUT" });
    const terminalEl = makeMockElement({
      tagName: "DIV",
      selectors: [".xterm"],
    });
    const popoverNode = {
      dataset: { slot: "popover-content" },
    } as unknown as EventTarget;

    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: false,
        blockingModalOpen: false,
        target: timelineDiv,
        composedPath: [timelineDiv],
      }),
    ).toBe(true);

    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: true,
        isComposing: false,
        submitting: false,
        blockingModalOpen: false,
        target: timelineDiv,
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: true,
        submitting: false,
        blockingModalOpen: false,
        target: timelineDiv,
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: true,
        blockingModalOpen: false,
        target: timelineDiv,
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: false,
        blockingModalOpen: true,
        target: timelineDiv,
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: false,
        blockingModalOpen: false,
        target: timelineDiv,
        composedPath: [timelineDiv, popoverNode],
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: false,
        blockingModalOpen: false,
        target: externalInput,
      }),
    ).toBe(false);
    expect(
      shouldEscapeDismissApproval({
        defaultPrevented: false,
        isComposing: false,
        submitting: false,
        blockingModalOpen: false,
        target: terminalEl,
      }),
    ).toBe(false);
  });

  test("shortcut registry closes Mod+F search before dismissing pending approval and respects modal and inert guards", () => {
    const registry = createShortcutRegistry();
    let searchOpen = true;
    let searchClosedCount = 0;
    let approvalDismissCount = 0;
    let isInert = false;

    const cardEl = {
      closest: (selector: string) =>
        selector === "[inert]" && isInert ? ({} as Element) : null,
    } as unknown as Element;

    registry.register(
      "close-view",
      () => {
        if (searchOpen) {
          searchOpen = false;
          searchClosedCount += 1;
          return true;
        }
        return false;
      },
      { scope: "thread", allowWhenModalOpen: false },
    );

    registry.register(
      "close-view",
      (event) => {
        if (
          shouldEscapeDismissApproval({
            defaultPrevented: event.defaultPrevented,
            isComposing: false,
            submitting: false,
            blockingModalOpen: false,
            target: event.target,
          })
        ) {
          approvalDismissCount += 1;
          return true;
        }
        return false;
      },
      {
        scope: "thread",
        priority: 19,
        allowWhenModalOpen: false,
        containerRef: { current: cardEl },
      },
    );

    const makeEscapeEvent = () => {
      let prevented = false;
      return {
        key: "Escape",
        code: "Escape",
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        isComposing: false,
        target: makeMockElement({ tagName: "BODY" }),
        get defaultPrevented() {
          return prevented;
        },
        preventDefault: () => {
          prevented = true;
        },
      } as unknown as KeyboardEvent;
    };

    // First Esc closes Mod+F search only.
    registry.dispatch(makeEscapeEvent(), {
      platform: "windows",
      modalOpen: false,
    });
    expect(searchClosedCount).toBe(1);
    expect(approvalDismissCount).toBe(0);

    // While a blocking modal is open, Esc does not dismiss the approval.
    registry.dispatch(makeEscapeEvent(), {
      platform: "windows",
      modalOpen: true,
    });
    expect(approvalDismissCount).toBe(0);

    // While the approval card container is inert, Esc does not dismiss it.
    isInert = true;
    registry.dispatch(makeEscapeEvent(), {
      platform: "windows",
      modalOpen: false,
    });
    expect(approvalDismissCount).toBe(0);

    // Once search is closed and stage is active, Esc safely dismisses the pending approval.
    isInert = false;
    registry.dispatch(makeEscapeEvent(), {
      platform: "windows",
      modalOpen: false,
    });
    expect(approvalDismissCount).toBe(1);
  });
});
