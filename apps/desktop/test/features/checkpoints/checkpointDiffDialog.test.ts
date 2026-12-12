/**
 * Component and seam tests for `CheckpointDiffDialog` / `CheckpointDiffDialogBody` and its
 * `fetchTurnCheckpointDiff` helper. Verifies `mode: "turn"` IPC payload construction, loading,
 * error + retry, binary file notice, 8 MiB truncation warning, empty diff notice, and unified
 * `<CodeView type="diff" />` rendering in both `zh-CN` and `en-US`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  CHECKPOINT_DIFF_MAX_BYTES,
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type CheckpointDiffRequest,
  type CheckpointDiffResult,
  type CheckpointFileSummary,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  CheckpointDiffDialogBody,
  fetchTurnCheckpointDiff,
} from "@/features/threads/checkpoints";
import i18n from "@/i18n";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

const NOOP = () => {};

const TEXT_FILE: CheckpointFileSummary = {
  path: "src/features/app.ts",
  oldPath: null,
  kind: "modified",
  additions: 5,
  deletions: 2,
  isBinary: false,
  beforeBlob: "b-before",
  afterBlob: "b-after",
};

const BINARY_FILE: CheckpointFileSummary = {
  path: "assets/icon.png",
  oldPath: null,
  kind: "added",
  additions: 0,
  deletions: 0,
  isBinary: true,
  beforeBlob: null,
  afterBlob: "b-bin",
};

const SAMPLE_PATCH = [
  "diff --git a/src/features/app.ts b/src/features/app.ts",
  "index 1111111..2222222 100644",
  "--- a/src/features/app.ts",
  "+++ b/src/features/app.ts",
  "@@ -1,3 +1,4 @@",
  " export const name = 'pamu';",
  "-export const version = 1;",
  "+export const version = 2;",
  "+export const checkpoints = true;",
  " export const ready = true;",
  "",
].join("\n");

// Renders a Dialog body inside I18nextProvider, TooltipProvider, and Dialog for static markup assertions.
async function renderDialogBody(
  locale: "zh-CN" | "en-US",
  props: Parameters<typeof CheckpointDiffDialogBody>[0],
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        { delay: 0 },
        createElement(
          Dialog,
          { open: true },
          createElement(CheckpointDiffDialogBody, props),
        ),
      ),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  await i18n.changeLanguage("zh-CN");
});

describe("CheckpointDiffDialogBody and fetchTurnCheckpointDiff", () => {
  test("fetchTurnCheckpointDiff invokes transport with mode='turn', scope='turn', and target file path", async () => {
    const calls: CheckpointDiffRequest[] = [];
    const expected: CheckpointDiffResult = {
      threadId: "thread-1",
      turnId: "turn-9",
      mode: "turn",
      path: "src/features/app.ts",
      diff: SAMPLE_PATCH,
      truncated: false,
      totalBytes: SAMPLE_PATCH.length,
    };

    const restoreTransport = installTestTransports({
      agent: {
        getCheckpointDiff: async (req) => {
          calls.push(req);
          return expected;
        },
      },
    });
    try {
      const result = await fetchTurnCheckpointDiff({
        threadId: "thread-1",
        turnId: "turn-9",
        path: "src/features/app.ts",
      });

      expect(result).toEqual(expected);
      expect(calls).toEqual([
        {
          threadId: "thread-1",
          turnId: "turn-9",
          mode: "turn",
          scope: "turn",
          path: "src/features/app.ts",
        },
      ]);
    } finally {
      restoreTransport();
    }
  });

  test("renders unified CodeView diff, header metadata, layout toggle, and line stats", async () => {
    const html = await renderDialogBody("zh-CN", {
      file: TEXT_FILE,
      diff: {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "turn",
        path: TEXT_FILE.path,
        diff: SAMPLE_PATCH,
        truncated: false,
        totalBytes: SAMPLE_PATCH.length,
      },
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });

    expect(html).toContain('data-testid="checkpoint-diff-dialog-body"');
    expect(html).toContain("app.ts");
    expect(html).toContain("src/features");
    expect(html).toContain("+5");
    expect(html).toContain("-2");
    expect(html).toContain('data-testid="checkpoint-diff-style-toggle"');
    expect(html).toContain("pamu-code-view-surface");
    expect(html).not.toContain('data-testid="code-view-raw-fallback"');
  });

  test("renders 8 MiB truncation warning banner and truncated plain-text preview in zh-CN and en-US", async () => {
    const truncatedDiff: CheckpointDiffResult = {
      threadId: "thread-1",
      turnId: "turn-1",
      mode: "turn",
      path: TEXT_FILE.path,
      diff: `${SAMPLE_PATCH}${CHECKPOINT_DIFF_TRUNCATED_MARKER}`,
      truncated: true,
      totalBytes: CHECKPOINT_DIFF_MAX_BYTES + 1024 * 1024,
    };

    const zhHtml = await renderDialogBody("zh-CN", {
      file: TEXT_FILE,
      diff: truncatedDiff,
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(zhHtml).toContain('data-testid="checkpoint-diff-truncated"');
    expect(zhHtml).toContain("8 MiB");
    expect(zhHtml).toContain("[truncated]");

    const enHtml = await renderDialogBody("en-US", {
      file: TEXT_FILE,
      diff: truncatedDiff,
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(enHtml).toContain('data-testid="checkpoint-diff-truncated"');
    expect(enHtml).toContain("8 MiB");
    expect(enHtml).toContain("9 MiB");
  });

  test("renders binary file notice, loading state, error with retry, and empty diff cleanly", async () => {
    const binaryHtml = await renderDialogBody("en-US", {
      file: BINARY_FILE,
      diff: {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "turn",
        path: BINARY_FILE.path,
        diff: "",
        truncated: false,
        totalBytes: 0,
      },
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(binaryHtml).toContain('data-testid="checkpoint-diff-binary"');
    expect(binaryHtml).toContain("icon.png");

    const loadingHtml = await renderDialogBody("zh-CN", {
      file: TEXT_FILE,
      diff: null,
      loading: true,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(loadingHtml).toContain('data-testid="checkpoint-diff-loading"');

    const errorHtml = await renderDialogBody("zh-CN", {
      file: TEXT_FILE,
      diff: null,
      loading: false,
      error: "Snapshot ref missing",
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(errorHtml).toContain('data-testid="checkpoint-diff-error"');
    expect(errorHtml).toContain("Snapshot ref missing");
    expect(errorHtml).toContain('data-testid="checkpoint-diff-retry"');

    const emptyHtml = await renderDialogBody("zh-CN", {
      file: TEXT_FILE,
      diff: {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "turn",
        path: TEXT_FILE.path,
        diff: "",
        truncated: false,
        totalBytes: 0,
      },
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
      onClose: NOOP,
    });
    expect(emptyHtml).toContain('data-testid="checkpoint-diff-empty"');
  });
});
