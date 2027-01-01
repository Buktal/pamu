/**
 * Unit tests for `useInlineThreadRename` and `InlineThreadRenameInput`.
 * Verifies focus/select lifecycle, validation toasts, `isTitleLocked` no-op saves,
 * CJK IME composition guards, Escape cancellation, blur commit, active-thread-switch
 * cancellation, failed-save refocus without duplicate toasts, and shared input markup.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "@/i18n";
import { MAX_THREAD_TITLE_CHARS, type Thread } from "@pamu/contracts";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createToastCapture } from "#test/support/toastCapture";
import {
  InlineThreadRenameInput,
  type UseInlineThreadRenameOptions,
  type UseInlineThreadRenameResult,
  useInlineThreadRename,
} from "@/features/shell/thread-menu";
import i18n from "@/i18n";
import { IME_POST_COMPOSITION_GRACE_MS } from "@/lib/ime";

// Creates a minimal Thread fixture for inline rename tests.
function makeThread(overrides: Partial<Thread> = {}): Thread {
  return {
    id: "thread-rename-1",
    workspaceId: "ws-1",
    workspace: "/tmp/pamu-workspace",
    worktreePath: null,
    worktreeBranch: null,
    executionRootAvailable: true,
    title: "Initial title",
    isTitleLocked: false,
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
    nativeSessionId: null,
    forkedFromThreadId: null,
    forkedFromTurnId: null,
    forkedFromTurnOrdinal: null,
    importSourceProviderId: null,
    isImportHistoryTruncated: false,
    importedAt: null,
    contextUsage: null,
    isContextUsagePending: false,
    permissionMode: "read_only",
    modelId: null,
    reasoningEffort: null,
    pinnedAt: null,
    archivedAt: null,
    createdAt: 1_000,
    updatedAt: 2_000,
    ...overrides,
  };
}

// Creates a minimal DOM container accepted by `react-dom/client` `createRoot` for null-rendering hook harnesses.
function createHookContainer(): HTMLElement {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  return {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
}

interface FakeInputElement {
  value: string;
  focusCount: number;
  selectCount: number;
  focus: () => void;
  select: () => void;
}

// Creates a mock HTMLInputElement tracking focus and select calls.
function createFakeInput(): FakeInputElement {
  const fake: FakeInputElement = {
    value: "",
    focusCount: 0,
    selectCount: 0,
    focus() {
      fake.focusCount += 1;
    },
    select() {
      fake.selectCount += 1;
    },
  };
  return fake;
}

// Builds a React KeyboardEvent-like object with preventDefault and stopPropagation spies.
function makeKeyEvent(
  overrides: Partial<{
    key: string;
    repeat: boolean;
    isComposing: boolean;
    keyCode: number;
  }> = {},
) {
  let prevented = false;
  let stopped = false;
  const nativeEvent = {
    key: overrides.key ?? "Enter",
    isComposing: overrides.isComposing ?? false,
    keyCode: overrides.keyCode ?? 13,
  };
  const event = {
    key: overrides.key ?? "Enter",
    repeat: overrides.repeat ?? false,
    nativeEvent,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {
      stopped = true;
    },
  } as unknown as React.KeyboardEvent<HTMLInputElement>;
  return {
    event,
    wasPrevented: () => prevented,
    wasStopped: () => stopped,
  };
}

interface HookHarness {
  current: () => UseInlineThreadRenameResult;
  rerender: (nextOptions: UseInlineThreadRenameOptions) => void;
  unmount: () => void;
}

interface RenameHookProbeProps {
  options: UseInlineThreadRenameOptions;
  fakeInput: FakeInputElement;
  syncedDraftRef: { current: string | null };
  onResult: (result: UseInlineThreadRenameResult) => void;
}

// Module-level probe component driving `useInlineThreadRename` inside a test root.
function RenameHookProbe({
  options,
  fakeInput,
  syncedDraftRef,
  onResult,
}: RenameHookProbeProps) {
  const result = useInlineThreadRename(options);
  result.inputRef.current = fakeInput as unknown as HTMLInputElement;
  if (syncedDraftRef.current !== result.draftTitle) {
    syncedDraftRef.current = result.draftTitle;
    fakeInput.value = result.draftTitle;
  }
  onResult(result);
  return null;
}

// Mounts `useInlineThreadRename` inside an I18nextProvider and exposes synchronous rerender/unmount controls.
function mountRenameHook(
  initialOptions: UseInlineThreadRenameOptions,
  fakeInput: FakeInputElement,
): HookHarness {
  const container = createHookContainer();
  const root: Root = createRoot(container);
  let latest: UseInlineThreadRenameResult | null = null;
  const syncedDraftRef: { current: string | null } = { current: null };

  const renderWith = (options: UseInlineThreadRenameOptions) => {
    act(() => {
      root.render(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(RenameHookProbe, {
            options,
            fakeInput,
            syncedDraftRef,
            onResult: (result) => {
              latest = result;
            },
          }),
        ),
      );
    });
  };

  renderWith(initialOptions);

  return {
    current: () => {
      if (!latest) throw new Error("Hook did not render");
      return latest;
    },
    rerender: renderWith,
    unmount: () => {
      act(() => {
        root.unmount();
      });
    },
  };
}

let previousActEnv: unknown;
let previousWindow: unknown;
let hadWindow = false;
let previousLanguage = "zh-CN";

beforeEach(async () => {
  const globals = globalThis as Record<string, unknown>;
  previousActEnv = globals.IS_REACT_ACT_ENVIRONMENT;
  globals.IS_REACT_ACT_ENVIRONMENT = true;
  hadWindow = "window" in globals && globals.window !== undefined;
  previousWindow = globals.window;
  if (!hadWindow) {
    globals.window = {
      event: undefined,
      HTMLIFrameElement: class {},
    };
  }
  previousLanguage = i18n.language;
  await i18n.changeLanguage("en");
});

afterEach(async () => {
  const globals = globalThis as Record<string, unknown>;
  globals.IS_REACT_ACT_ENVIRONMENT = previousActEnv;
  if (hadWindow) {
    globals.window = previousWindow;
  } else {
    delete globals.window;
  }
  await i18n.changeLanguage(previousLanguage);
});

describe("useInlineThreadRename", () => {
  test("beginRename pre-populates draft, runs onBeginRename, focuses/selects input, and respects canRename", () => {
    const fakeInput = createFakeInput();
    let beginHookCalls = 0;
    const thread = makeThread({ title: "Refactor shell" });

    const harness = mountRenameHook(
      {
        thread,
        onRename: async () => true,
        canRename: false,
        onBeginRename: () => {
          beginHookCalls += 1;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      expect(harness.current().editing).toBe(false);
      expect(beginHookCalls).toBe(0);
      expect(fakeInput.focusCount).toBe(0);
      expect(fakeInput.selectCount).toBe(0);

      harness.rerender({
        thread,
        onRename: async () => true,
        canRename: true,
        onBeginRename: () => {
          beginHookCalls += 1;
        },
      });
      act(() => {
        harness.current().beginRename();
      });

      expect(harness.current().editing).toBe(true);
      expect(harness.current().draftTitle).toBe("Refactor shell");
      expect(harness.current().hasError).toBe(false);
      expect(beginHookCalls).toBe(1);
      expect(fakeInput.focusCount).toBe(1);
      expect(fakeInput.selectCount).toBe(1);
    } finally {
      harness.unmount();
    }
  });

  test("validation errors emit one toast, mark hasError, refocus input, and clear on edit", async () => {
    const fakeInput = createFakeInput();
    const toastCapture = createToastCapture();
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Original" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      expect(fakeInput.focusCount).toBe(1);

      act(() => {
        harness.current().inputProps.onChangeTitle("   ");
      });
      await act(async () => {
        const enter = makeKeyEvent({ key: "Enter" });
        harness.current().inputProps.onKeyDown(enter.event);
        expect(enter.wasPrevented()).toBe(true);
      });

      expect(harness.current().editing).toBe(true);
      expect(harness.current().hasError).toBe(true);
      expect(fakeInput.focusCount).toBe(2);
      expect(toastCapture.toasts).toHaveLength(1);
      expect(toastCapture.latestError()).toBe(
        i18n.t("sidebar.renameEmptyError"),
      );

      act(() => {
        harness
          .current()
          .inputProps.onChangeTitle("a".repeat(MAX_THREAD_TITLE_CHARS + 1));
      });
      expect(harness.current().hasError).toBe(false);

      await act(async () => {
        await harness.current().commitRename(false);
      });
      expect(harness.current().editing).toBe(true);
      expect(harness.current().hasError).toBe(true);
      expect(fakeInput.focusCount).toBe(3);
      expect(toastCapture.toasts).toHaveLength(2);
      expect(toastCapture.latestError()).toBe(
        i18n.t("sidebar.renameTooLongError", { max: MAX_THREAD_TITLE_CHARS }),
      );
      expect(renameCalls).toEqual([]);
    } finally {
      toastCapture.dispose();
      harness.unmount();
    }
  });

  test("skips onRename when isTitleLocked is true and title is unchanged, but saves when unlocked", async () => {
    const fakeInput = createFakeInput();
    const renameCalls: string[] = [];
    const lockedThread = makeThread({
      title: "Locked title",
      isTitleLocked: true,
    });
    const harness = mountRenameHook(
      {
        thread: lockedThread,
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      await act(async () => {
        await harness.current().commitRename(false);
      });
      expect(harness.current().editing).toBe(false);
      expect(renameCalls).toEqual([]);

      const unlockedThread = makeThread({
        id: "thread-unlocked",
        title: "Auto title",
        isTitleLocked: false,
      });
      harness.rerender({
        thread: unlockedThread,
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      });
      act(() => {
        harness.current().beginRename();
      });
      await act(async () => {
        await harness.current().commitRename(false);
      });
      expect(harness.current().editing).toBe(false);
      expect(renameCalls).toEqual(["Auto title"]);
    } finally {
      harness.unmount();
    }
  });

  test("blocks Enter and Escape during active or recently ended CJK IME composition and key repeat", async () => {
    const fakeInput = createFakeInput();
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "中文标题" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });

      for (const signal of [
        { isComposing: true },
        { keyCode: 229 },
        { key: "Process" },
      ]) {
        await act(async () => {
          harness
            .current()
            .inputProps.onKeyDown(
              makeKeyEvent({ key: "Enter", ...signal }).event,
            );
          harness
            .current()
            .inputProps.onKeyDown(
              makeKeyEvent({ key: "Escape", ...signal }).event,
            );
        });
      }
      expect(harness.current().editing).toBe(true);
      expect(renameCalls).toEqual([]);

      act(() => {
        harness.current().inputProps.onCompositionStart();
      });
      await act(async () => {
        harness
          .current()
          .inputProps.onKeyDown(makeKeyEvent({ key: "Enter" }).event);
        harness
          .current()
          .inputProps.onKeyDown(makeKeyEvent({ key: "Escape" }).event);
      });
      expect(harness.current().editing).toBe(true);
      expect(renameCalls).toEqual([]);

      act(() => {
        harness.current().inputProps.onCompositionEnd();
      });
      await act(async () => {
        harness
          .current()
          .inputProps.onKeyDown(makeKeyEvent({ key: "Enter" }).event);
      });
      expect(harness.current().editing).toBe(true);
      expect(renameCalls).toEqual([]);

      await Bun.sleep(IME_POST_COMPOSITION_GRACE_MS + 10);

      await act(async () => {
        harness
          .current()
          .inputProps.onKeyDown(
            makeKeyEvent({ key: "Enter", repeat: true }).event,
          );
      });
      expect(harness.current().editing).toBe(true);
      expect(renameCalls).toEqual([]);

      await act(async () => {
        harness
          .current()
          .inputProps.onKeyDown(makeKeyEvent({ key: "Enter" }).event);
      });
      expect(harness.current().editing).toBe(false);
      expect(renameCalls).toEqual(["中文标题"]);
    } finally {
      harness.unmount();
    }
  });

  test("Escape cancels editing without saving and suppresses subsequent blur commit", async () => {
    const fakeInput = createFakeInput();
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Before" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("Modified");
      });

      const esc = makeKeyEvent({ key: "Escape" });
      act(() => {
        harness.current().inputProps.onKeyDown(esc.event);
      });
      expect(esc.wasPrevented()).toBe(true);
      expect(esc.wasStopped()).toBe(true);
      expect(harness.current().editing).toBe(false);

      await act(async () => {
        harness.current().inputProps.onBlur();
      });
      expect(renameCalls).toEqual([]);
    } finally {
      harness.unmount();
    }
  });

  test("blur cancels empty drafts without toast and commits valid drafts", async () => {
    const fakeInput = createFakeInput();
    const toastCapture = createToastCapture();
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Initial" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("   ");
      });
      await act(async () => {
        harness.current().inputProps.onBlur();
      });
      expect(harness.current().editing).toBe(false);
      expect(toastCapture.toasts).toHaveLength(0);
      expect(renameCalls).toEqual([]);

      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("  Renamed via blur  ");
      });
      await act(async () => {
        harness.current().inputProps.onBlur();
      });
      expect(harness.current().editing).toBe(false);
      expect(renameCalls).toEqual(["Renamed via blur"]);
    } finally {
      toastCapture.dispose();
      harness.unmount();
    }
  });

  test("cancels editing cleanly when active thread switches mid-edit", async () => {
    const fakeInput = createFakeInput();
    const renameCalls: Array<{ id: string; title: string }> = [];
    const onRename = async (thread: Thread, title: string) => {
      renameCalls.push({ id: thread.id, title });
      return true;
    };
    const threadA = makeThread({ id: "thread-a", title: "Thread A" });
    const threadB = makeThread({ id: "thread-b", title: "Thread B" });
    const harness = mountRenameHook({ thread: threadA, onRename }, fakeInput);

    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("Draft for A");
      });
      expect(harness.current().editing).toBe(true);

      harness.rerender({ thread: threadB, onRename });
      expect(harness.current().editing).toBe(false);
      expect(harness.current().hasError).toBe(false);

      await act(async () => {
        harness.current().inputProps.onBlur();
      });
      expect(renameCalls).toEqual([]);
    } finally {
      harness.unmount();
    }
  });

  test("failed save keeps draft, marks hasError, refocuses input, and emits zero duplicate toasts", async () => {
    const fakeInput = createFakeInput();
    const toastCapture = createToastCapture();
    let shouldSucceed = false;
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Original" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return shouldSucceed;
        },
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("Failing title");
      });
      await act(async () => {
        await harness.current().commitRename(false);
      });

      expect(renameCalls).toEqual(["Failing title"]);
      expect(harness.current().editing).toBe(true);
      expect(harness.current().draftTitle).toBe("Failing title");
      expect(harness.current().hasError).toBe(true);
      expect(harness.current().savingRename).toBe(false);
      expect(fakeInput.focusCount).toBe(2);
      expect(toastCapture.toasts).toHaveLength(0);

      shouldSucceed = true;
      await act(async () => {
        await harness.current().commitRename(false);
      });
      expect(renameCalls).toEqual(["Failing title", "Failing title"]);
      expect(harness.current().editing).toBe(false);
    } finally {
      toastCapture.dispose();
      harness.unmount();
    }
  });

  test("isolates stale save settlement across cancel+restart on the same thread and ignores blur during IME", async () => {
    const fakeInput = createFakeInput();
    const resolvers: Array<(ok: boolean) => void> = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Original" }),
        onRename: () =>
          new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          }),
      },
      fakeInput,
    );

    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("First attempt");
      });
      let firstSave!: Promise<void>;
      act(() => {
        firstSave = harness.current().commitRename(false);
      });
      expect(harness.current().savingRename).toBe(true);

      // Cancel and re-open rename on the same thread while the first RPC is still pending.
      act(() => {
        harness.current().cancelRename();
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onChangeTitle("Fresh edit");
      });
      await act(async () => {
        resolvers[0]?.(false);
        await firstSave;
      });
      // Stale settlement must not flip error state or steal focus from the new session.
      expect(harness.current().editing).toBe(true);
      expect(harness.current().hasError).toBe(false);
      expect(harness.current().draftTitle).toBe("Fresh edit");

      // Blur during active IME composition must not commit.
      act(() => {
        harness.current().inputProps.onCompositionStart();
        harness.current().inputProps.onBlur();
      });
      expect(resolvers).toHaveLength(1);
    } finally {
      harness.unmount();
    }
  });

  test("IME blur grace timer commits the live DOM draft value after composition ends", async () => {
    const fakeInput = createFakeInput();
    const submittedTitles: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Old title" }),
        onRename: async (_thread, title) => {
          submittedTitles.push(title);
          return true;
        },
        canRename: true,
      },
      fakeInput,
    );

    const previousDocDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    Object.defineProperty(globalThis, "document", {
      value: { activeElement: null },
      configurable: true,
      writable: true,
    });
    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onCompositionStart();
        harness.current().inputProps.onCompositionEnd();
        // Simulate browser updating the input value right before blur grace fires.
        fakeInput.value = "中文标题";
        harness.current().inputProps.onBlur();
      });
      expect(submittedTitles).toEqual([]);

      await act(async () => {
        await new Promise((resolve) =>
          setTimeout(resolve, IME_POST_COMPOSITION_GRACE_MS + 40),
        );
      });
      expect(submittedTitles).toEqual(["中文标题"]);
    } finally {
      if (previousDocDescriptor) {
        Object.defineProperty(globalThis, "document", previousDocDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
      harness.unmount();
    }
  });
});

describe("InlineThreadRenameInput", () => {
  test("renders shared ARIA attributes, maxLength, optional testId, and error border classes", () => {
    const baseProps = {
      inputRef: { current: null },
      draftTitle: "Rename target",
      savingRename: false,
      onChangeTitle: () => {},
      onCompositionStart: () => {},
      onCompositionEnd: () => {},
      onFocus: () => {},
      onKeyDown: () => {},
      onBlur: () => {},
    };

    const normalHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <InlineThreadRenameInput
          {...baseProps}
          hasError={false}
          testId="titlebar-rename-input"
          className="h-7 w-56 font-medium sm:w-72"
        />
      </I18nextProvider>,
    );
    expect(normalHtml).toContain('data-testid="titlebar-rename-input"');
    expect(normalHtml).toContain(`maxLength="${MAX_THREAD_TITLE_CHARS + 20}"`);
    expect(normalHtml).toContain('aria-invalid="false"');
    expect(normalHtml).toContain("border-input-border");
    expect(normalHtml).toContain("h-7");

    const errorHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <InlineThreadRenameInput
          {...baseProps}
          hasError={true}
          savingRename={true}
          className="h-8 w-full min-w-0"
        />
      </I18nextProvider>,
    );
    expect(errorHtml).not.toContain("data-testid=");
    expect(errorHtml).toContain('aria-invalid="true"');
    expect(errorHtml).toContain("disabled");
    expect(errorHtml).toContain("border-destructive");
    expect(errorHtml).toContain("h-8");
  });

  test("round13: blur grace timer does not commit raw CJK pre-edit text while composition stays active past 80ms", async () => {
    const fakeInput = createFakeInput();
    const renameCalls: string[] = [];
    const harness = mountRenameHook(
      {
        thread: makeThread({ title: "Original" }),
        onRename: async (_thread, title) => {
          renameCalls.push(title);
          return true;
        },
      },
      fakeInput,
    );
    const previousDocDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "document",
    );
    Object.defineProperty(globalThis, "document", {
      value: { activeElement: null },
      configurable: true,
      writable: true,
    });
    try {
      act(() => {
        harness.current().beginRename();
      });
      act(() => {
        harness.current().inputProps.onCompositionStart();
        fakeInput.value = "nihao";
        harness.current().inputProps.onChangeTitle("nihao");
        harness.current().inputProps.onBlur();
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(renameCalls).toEqual([]);
      expect(harness.current().editing).toBe(true);

      await act(async () => {
        fakeInput.value = "你好";
        harness.current().inputProps.onChangeTitle("你好");
        harness.current().inputProps.onCompositionEnd();
      });
      expect(renameCalls).toEqual(["你好"]);
      expect(harness.current().editing).toBe(false);
    } finally {
      if (previousDocDescriptor) {
        Object.defineProperty(globalThis, "document", previousDocDescriptor);
      } else {
        delete (globalThis as Record<string, unknown>).document;
      }
      harness.unmount();
    }
  });
});
