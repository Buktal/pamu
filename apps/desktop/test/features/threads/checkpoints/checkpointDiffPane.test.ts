/**
 * Component and seam tests for `CheckpointDiffPane` / `CheckpointDiffPaneBody` and its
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
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  CheckpointDiffPaneBody,
  fetchTurnCheckpointDiff,
} from "@/features/threads/checkpoints";
import i18n from "@/i18n";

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

// Renders a diff pane body inside I18nextProvider for static markup assertions.
async function renderPaneBody(
  locale: "zh-CN" | "en-US",
  props: Parameters<typeof CheckpointDiffPaneBody>[0],
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(CheckpointDiffPaneBody, props),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  await i18n.changeLanguage("zh-CN");
});

describe("CheckpointDiffPaneBody and fetchTurnCheckpointDiff", () => {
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

  test("renders unified CodeView diff, header metadata, layout toggle, open menu, and line stats", async () => {
    const html = await renderPaneBody("zh-CN", {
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
      openMenuItems: [{ id: "copy", label: "复制相对路径", onSelect: NOOP }],
      onPrimaryOpen: NOOP,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });

    expect(html).toContain('data-testid="checkpoint-diff-pane"');
    expect(html).toContain('data-testid="checkpoint-diff-open"');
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

    const zhHtml = await renderPaneBody("zh-CN", {
      file: TEXT_FILE,
      diff: truncatedDiff,
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(zhHtml).toContain('data-testid="checkpoint-diff-truncated"');
    expect(zhHtml).toContain("8 MiB");
    expect(zhHtml).toContain("[truncated]");

    const enHtml = await renderPaneBody("en-US", {
      file: TEXT_FILE,
      diff: truncatedDiff,
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(enHtml).toContain('data-testid="checkpoint-diff-truncated"');
    expect(enHtml).toContain("8 MiB");
    expect(enHtml).toContain("9 MiB");
  });

  test("renders binary file notice, loading state, error with retry, and empty diff cleanly", async () => {
    const binaryHtml = await renderPaneBody("en-US", {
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
    });
    expect(binaryHtml).toContain('data-testid="checkpoint-diff-binary"');
    expect(binaryHtml).toContain("icon.png");

    const loadingHtml = await renderPaneBody("zh-CN", {
      file: TEXT_FILE,
      diff: null,
      loading: true,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(loadingHtml).toContain('data-testid="checkpoint-diff-loading"');

    const errorHtml = await renderPaneBody("zh-CN", {
      file: TEXT_FILE,
      diff: null,
      loading: false,
      error: "Snapshot ref missing",
      diffStyle: "unified",
      wrapLines: false,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(errorHtml).toContain('data-testid="checkpoint-diff-error"');
    expect(errorHtml).toContain("Snapshot ref missing");
    expect(errorHtml).toContain('data-testid="checkpoint-diff-retry"');

    const emptyHtml = await renderPaneBody("zh-CN", {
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
    });
    expect(emptyHtml).toContain('data-testid="checkpoint-diff-empty"');
  });

  test("disables primary Open button for deleted files while keeping dropdown trigger enabled", async () => {
    const deletedFile: CheckpointFileSummary = {
      ...TEXT_FILE,
      kind: "deleted",
      additions: 0,
      deletions: 4,
      afterBlob: null,
    };
    const html = await renderPaneBody("zh-CN", {
      file: deletedFile,
      diff: {
        threadId: "thread-1",
        turnId: "turn-1",
        mode: "turn",
        path: deletedFile.path,
        diff: SAMPLE_PATCH,
        truncated: false,
        totalBytes: SAMPLE_PATCH.length,
      },
      loading: false,
      error: null,
      diffStyle: "unified",
      wrapLines: false,
      openMenuItems: [{ id: "copy", label: "复制相对路径", onSelect: NOOP }],
      onPrimaryOpen: undefined,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    const primaryMatch = html.match(
      /<button[^>]*data-testid="checkpoint-diff-open-primary"[^>]*>/,
    );
    const menuMatch = html.match(
      /<button[^>]*data-testid="checkpoint-diff-open-menu"[^>]*>/,
    );
    expect(primaryMatch?.[0]).toContain('disabled=""');
    expect(menuMatch?.[0]).not.toContain('disabled=""');
  });

  test("renders keyboard add-comment trigger in header only when enableLineComments is true", async () => {
    const enabledHtml = await renderPaneBody("en-US", {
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
      enableLineComments: true,
      onOpenLineCommentPicker: NOOP,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(enabledHtml).toContain('data-testid="checkpoint-diff-add-comment"');

    const disabledHtml = await renderPaneBody("en-US", {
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
      enableLineComments: false,
      onOpenLineCommentPicker: NOOP,
      onDiffStyleChange: NOOP,
      onToggleWrapLines: NOOP,
      onRetry: NOOP,
    });
    expect(disabledHtml).not.toContain(
      'data-testid="checkpoint-diff-add-comment"',
    );
  });
});
