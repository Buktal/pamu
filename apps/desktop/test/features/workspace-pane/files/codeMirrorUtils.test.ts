/**
 * Unit tests for CodeMirror 6 IME-safe keyboard shortcut handling, editor DOM focus scoping,
 * and lightweight CM6 buffer registry lifecycle (zero CodeMirror runtime imports).
 */
import { describe, expect, test } from "bun:test";
import {
  clearCodeMirrorBuffer,
  clearExecutionRootCodeMirrorBuffers,
  getCodeMirrorBuffer,
  setCodeMirrorBuffer,
} from "@/features/workspace-pane/file-editor/codeMirrorBufferRegistry";
import {
  handleCodeEditorKeydown,
  isTargetInsideCodeEditor,
} from "@/features/workspace-pane/file-editor/codeMirrorUtils";

function makeKeyEvent(overrides: Partial<KeyboardEvent> = {}) {
  let prevented = false;
  let stopped = false;
  const event = {
    key: "",
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    keyCode: 0,
    preventDefault: () => {
      prevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
    ...overrides,
  } as KeyboardEvent;
  return {
    event,
    wasPrevented: () => prevented,
    wasStopped: () => stopped,
  };
}

describe("codeMirrorUtils & codeMirrorBufferRegistry", () => {
  test("yields Mod+S and Mod+F during active CJK IME composition (isComposing or keyCode 229)", () => {
    let saved = 0;
    let found = 0;

    for (const imeFlags of [
      { isComposing: true, keyCode: 0 },
      { isComposing: false, keyCode: 229 },
    ]) {
      for (const key of ["s", "f"]) {
        const { event, wasPrevented } = makeKeyEvent({
          key,
          ctrlKey: true,
          ...imeFlags,
        });
        const handled = handleCodeEditorKeydown({
          event,
          platform: "windows",
          onSave: () => {
            saved += 1;
          },
          onOpenFind: () => {
            found += 1;
          },
        });
        // Returns true so CodeMirror's own keymaps ignore the IME event without preventing browser composition.
        expect(handled).toBe(true);
        expect(wasPrevented()).toBe(false);
      }
    }

    expect(saved).toBe(0);
    expect(found).toBe(0);
  });

  test("triggers onSave for Mod+S and onOpenFind for Mod+F outside IME composition per platform", () => {
    let saved = 0;
    let found = 0;

    const winSave = makeKeyEvent({ key: "s", ctrlKey: true });
    expect(
      handleCodeEditorKeydown({
        event: winSave.event,
        platform: "windows",
        onSave: () => {
          saved += 1;
        },
        onOpenFind: () => {
          found += 1;
        },
      }),
    ).toBe(true);
    expect(winSave.wasPrevented()).toBe(true);
    expect(winSave.wasStopped()).toBe(true);
    expect(saved).toBe(1);

    const macFind = makeKeyEvent({ key: "F", metaKey: true });
    expect(
      handleCodeEditorKeydown({
        event: macFind.event,
        platform: "macos",
        onSave: () => {
          saved += 1;
        },
        onOpenFind: () => {
          found += 1;
        },
      }),
    ).toBe(true);
    expect(macFind.wasPrevented()).toBe(true);
    expect(macFind.wasStopped()).toBe(true);
    expect(found).toBe(1);

    // Non-matching chord returns false so CodeMirror handles normal editing.
    const regularKey = makeKeyEvent({ key: "a" });
    expect(
      handleCodeEditorKeydown({
        event: regularKey.event,
        platform: "windows",
        onSave: () => {
          saved += 1;
        },
        onOpenFind: () => {
          found += 1;
        },
      }),
    ).toBe(false);
  });

  test("detects whether an event target sits inside a mounted CodeMirror editor container", () => {
    const insideTarget = {
      closest: (selector: string) =>
        selector === '[data-code-editor="true"]' ? {} : null,
    };
    const outsideTarget = {
      closest: () => null,
    };
    expect(isTargetInsideCodeEditor(insideTarget)).toBe(true);
    expect(isTargetInsideCodeEditor(outsideTarget)).toBe(false);
    expect(isTargetInsideCodeEditor(null)).toBe(false);
  });

  test("manages per-execution-root opaque CodeMirror buffer cache entries cleanly", () => {
    const rootKey = "ws-buf::main";
    clearExecutionRootCodeMirrorBuffers(rootKey);
    setCodeMirrorBuffer(rootKey, "src/a.ts", {
      state: { id: "state-a" },
      scroll: null,
      resetNonce: 0,
    });
    setCodeMirrorBuffer(rootKey, "src/b.ts", {
      state: { id: "state-b" },
      scroll: null,
      resetNonce: 0,
    });

    expect(getCodeMirrorBuffer(rootKey, "src/a.ts")?.state).toEqual({
      id: "state-a",
    });

    clearCodeMirrorBuffer(rootKey, "src/a.ts");
    expect(getCodeMirrorBuffer(rootKey, "src/a.ts")).toBeUndefined();
    expect(getCodeMirrorBuffer(rootKey, "src/b.ts")?.state).toEqual({
      id: "state-b",
    });

    clearExecutionRootCodeMirrorBuffers(rootKey);
    expect(getCodeMirrorBuffer(rootKey, "src/b.ts")).toBeUndefined();
  });
});
