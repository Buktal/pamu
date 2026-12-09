/**
 * Static-markup UI and integration tests for file conflict & path-changed recovery UI:
 * - Semantic conflict banner (View/Hide Diff, Adopt disk version, Overwrite disk with my edits)
 * - Inline unified `<CodeView>` conflict diff view (text diff, binary fallback, too-large fallback, identical text)
 * - Path-changed banner (`deleted` with Recreate + Discard vs `replaced_by_directory` with Discard only)
 * - Clean read-only missing/path-changed preview state & `WorkspaceFilePreviewPane` integration in zh-CN and en-US
 */
import { describe, expect, mock, test } from "bun:test";
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type Workspace,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { FileTabConflictState } from "@/features/workspace-pane/file-editor/fileEditorModel";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import { WorkspaceFileConflictBanner } from "@/features/workspace-pane/unsaved-guard/WorkspaceFileConflictBanner";
import { WorkspaceFilePathChangedBanner } from "@/features/workspace-pane/unsaved-guard/WorkspaceFilePathChangedBanner";
import i18n from "@/i18n";
import {
  deriveExecutionRootContext,
  type ExecutionRootContext,
} from "@/lib/executionRoot";

// Shim Vite's `?worker` query import so Bun SSR tests can mount the real `<CodeView>` pipeline.
mock.module("@pierre/diffs/worker/worker.js?worker", () => ({
  default: class MockDiffsWorker {},
}));

const { WorkspaceFileConflictDiffView } = await import(
  "@/features/workspace-pane/unsaved-guard/WorkspaceFileConflictDiffView"
);
const { WorkspaceFilePreviewBody } = await import(
  "@/features/workspace-pane/file-preview/WorkspaceFilePreviewBody"
);
const { WorkspaceFilePreviewPane } = await import(
  "@/features/workspace-pane/file-preview/WorkspaceFilePreviewPane"
);

const TEST_WORKSPACE: Workspace = {
  id: "ws-74-ui",
  path: "/repo/pamu",
  name: "Pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
};

const TEST_EXECUTION_ROOT: ExecutionRootContext = (() => {
  const derived = deriveExecutionRootContext({
    workspace: TEST_WORKSPACE,
    thread: null,
  });
  if (!derived) throw new Error("Expected derived execution root");
  return derived;
})();

async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(TooltipProvider, { delay: 0 }, node),
    ),
  );
}

function makeTextPreview(
  relativePath: string,
  content: string,
  revision = "rev-1",
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: new TextEncoder().encode(content).byteLength,
    lineCount: content.split(/\r?\n/).length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: relativePath.split(".").pop() ?? null,
    revision,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
  };
}

function makeTextConflict(showingDiff = false): FileTabConflictState {
  return {
    currentRevision: "rev-agent",
    currentByteLength: 40,
    currentModifiedUnixMs: 1_700_000_002_000,
    diskContent: {
      kind: "text",
      content: "const mode = 'agent';\nconst keep = true;\n",
      hasUtf8Bom: false,
      lineEnding: "lf",
    },
    detectedAt: 1_700_000_002_000,
    showingDiff,
  };
}

describe("File conflict UI — conflict banner, inline CodeView diff, and path-changed recovery", () => {
  test("renders conflict banner with View/Hide Diff, Adopt disk version, and Overwrite actions in zh-CN and en-US", async () => {
    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFileConflictBanner, {
        conflict: makeTextConflict(false),
        saving: false,
        onToggleDiff: () => {},
        onAdoptDisk: () => {},
        onOverwriteDisk: () => {},
      }),
    );

    expect(zhHtml).toContain("workspace-file-conflict-banner");
    expect(zhHtml).toContain("workspace-file-conflict-toggle-diff");
    expect(zhHtml).toContain("workspace-file-conflict-adopt-disk");
    expect(zhHtml).toContain("workspace-file-conflict-overwrite");
    expect(zhHtml).toContain("查看 Diff");
    expect(zhHtml).toContain("采用磁盘版本");
    expect(zhHtml).toContain("用我的修改覆盖磁盘");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFileConflictBanner, {
        conflict: makeTextConflict(true),
        saving: false,
        onToggleDiff: () => {},
        onAdoptDisk: () => {},
        onOverwriteDisk: () => {},
      }),
    );
    expect(enHtml).toContain("Hide Diff");
    expect(enHtml).toContain("Adopt disk version");
    expect(enHtml).toContain("Overwrite disk with my edits");
  });

  test("renders unified CodeView diff for text conflicts and explicit fallback cards for binary or oversized disk files", async () => {
    const diffHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFileConflictDiffView, {
        relativePath: "src/app.ts",
        conflict: makeTextConflict(true),
        draftContent: "const mode = 'user';\nconst keep = true;\n",
        baseHasUtf8Bom: false,
        baseLineEnding: "lf",
        wrapLines: false,
        onCloseDiff: () => {},
      }),
    );

    expect(diffHtml).toContain("workspace-file-conflict-diff-view");
    expect(diffHtml).toContain("workspace-file-conflict-back-to-editor");
    expect(diffHtml).toContain("pamu-code-view-surface");
    expect(diffHtml).toContain("Unified");
    expect(diffHtml).toContain("Split");

    const binaryHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFileConflictDiffView, {
        relativePath: "assets/data.bin",
        conflict: {
          ...makeTextConflict(true),
          diskContent: { kind: "binary" },
        },
        draftContent: "local text\n",
        baseHasUtf8Bom: false,
        baseLineEnding: "lf",
        wrapLines: false,
        onCloseDiff: () => {},
      }),
    );
    expect(binaryHtml).toContain("workspace-file-conflict-diff-binary");

    const tooLargeHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFileConflictDiffView, {
        relativePath: "logs/huge.log",
        conflict: {
          ...makeTextConflict(true),
          currentByteLength: WORKSPACE_EDIT_MAX_BYTES + 1024,
          diskContent: {
            kind: "too_large",
            limitBytes: WORKSPACE_EDIT_MAX_BYTES,
          },
        },
        draftContent: "local text\n",
        baseHasUtf8Bom: false,
        baseLineEnding: "lf",
        wrapLines: false,
        onCloseDiff: () => {},
      }),
    );
    expect(tooLargeHtml).toContain("workspace-file-conflict-diff-too-large");
  });

  test("renders path-changed banner with Recreate only for deleted files (never when replaced by directory)", async () => {
    const deletedHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePathChangedBanner, {
        pathChange: { reason: "deleted", detectedAt: 1_700_000_000_000 },
        saving: false,
        onSaveToOriginalPath: () => {},
        onDiscard: () => {},
      }),
    );
    expect(deletedHtml).toContain("workspace-file-path-changed-banner");
    expect(deletedHtml).toContain("workspace-file-path-changed-recreate");
    expect(deletedHtml).toContain("workspace-file-path-changed-discard");
    expect(deletedHtml).toContain("重新保存到原路径");
    expect(deletedHtml).toContain("放弃修改");

    const replacedHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFilePathChangedBanner, {
        pathChange: {
          reason: "replaced_by_directory",
          detectedAt: 1_700_000_000_000,
        },
        saving: false,
        onSaveToOriginalPath: () => {},
        onDiscard: () => {},
      }),
    );
    expect(replacedHtml).toContain("workspace-file-path-changed-banner");
    expect(replacedHtml).not.toContain("workspace-file-path-changed-recreate");
    expect(replacedHtml).toContain("workspace-file-path-changed-discard");
    expect(replacedHtml).toContain("Discard edits");
  });

  test("renders clean missing-on-disk preview state and full WorkspaceFilePreviewPane conflict/path-change integration", async () => {
    const cleanMissingHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewBody, {
        fileName: "gone.ts",
        loading: false,
        error: null,
        missingOnDisk: { reason: "deleted", detectedAt: 1_700_000_000_000 },
        classified: null,
        viewMode: "source",
        wrapLines: false,
        imageDimensions: null,
        onImageDimensionsChange: () => {},
        onRevealInFileManager: () => {},
        onOpenExternal: () => {},
        onRetryMissing: () => {},
        onCloseTab: () => {},
      }),
    );
    expect(cleanMissingHtml).toContain("workspace-file-preview-missing");

    // Full WorkspaceFilePreviewPane integration with active conflict + showingDiff: true.
    const transport = {
      readWorkspaceFilePreview: async ({
        relativePath,
      }: {
        workspaceId: string;
        relativePath: string;
      }) =>
        makeTextPreview(
          relativePath,
          "const mode = 'initial';\nconst keep = true;\n",
          "rev-init",
        ),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    };
    const rootKey = TEST_EXECUTION_ROOT.rootKey;
    const store = createWorkspaceFileEditorStore(transport);
    await store.getState().openFileTab({
      workspaceId: TEST_WORKSPACE.id,
      workspaceName: TEST_WORKSPACE.name,
      workspacePath: TEST_WORKSPACE.path,
      relativePath: "src/app.ts",
    });
    store.getState().enterEditMode(rootKey, "src/app.ts");
    store
      .getState()
      .updateDraftContent(
        rootKey,
        "src/app.ts",
        "const mode = 'user';\nconst keep = true;\n",
      );
    store.getState().applyExternalConflict(rootKey, "src/app.ts", {
      currentRevision: "rev-agent",
      currentByteLength: 40,
      currentModifiedUnixMs: 1_700_000_002_000,
      diskContent: {
        kind: "text",
        content: "const mode = 'agent';\nconst keep = true;\n",
        hasUtf8Bom: false,
        lineEnding: "lf",
      },
    });
    store.getState().setTabShowingConflictDiff(rootKey, "src/app.ts", true);

    // Zustand v5 `renderToStaticMarkup` reads `getInitialState()`, so snapshot transitioned state for SSR assertions.
    const conflictSnapshotStore = createWorkspaceFileEditorStore(transport, {
      byRoot: store.getState().byRoot,
    });
    const paneHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: TEST_EXECUTION_ROOT,
        editorStore: conflictSnapshotStore,
      }),
    );
    expect(paneHtml).toContain("file-tab-conflict-indicator");
    expect(paneHtml).toContain("workspace-file-conflict-banner");
    expect(paneHtml).toContain("workspace-file-conflict-diff-view");
    expect(paneHtml).toContain("pamu-code-view-surface");

    // Path-changed dirty state renders path-changed banner with Recreate + Discard inside the full pane.
    store.getState().applyExternalPathChange(rootKey, "src/app.ts", "deleted");
    const pathChangedSnapshotStore = createWorkspaceFileEditorStore(transport, {
      byRoot: store.getState().byRoot,
    });
    const pathChangedHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: TEST_EXECUTION_ROOT,
        editorStore: pathChangedSnapshotStore,
      }),
    );
    expect(pathChangedHtml).toContain("file-tab-missing-indicator");
    expect(pathChangedHtml).toContain("workspace-file-path-changed-banner");
    expect(pathChangedHtml).toContain("workspace-file-path-changed-recreate");
    expect(pathChangedHtml).toContain("workspace-file-path-changed-discard");

    // Discarding edits on the deleted file transitions cleanly to read-only missing preview without Edit button.
    store.getState().discardTabChanges(rootKey, "src/app.ts");
    const cleanAfterDiscardStore = createWorkspaceFileEditorStore(transport, {
      byRoot: store.getState().byRoot,
    });
    const discardedHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: TEST_EXECUTION_ROOT,
        editorStore: cleanAfterDiscardStore,
      }),
    );
    expect(discardedHtml).toContain("workspace-file-preview-missing");
    expect(discardedHtml).not.toContain("workspace-file-edit-button");

    // Over-2 MiB (3 MiB <= 8 MiB) text file renders read-only preview with semantic info banner + external-open CTA.
    const overLimitTransport = {
      readWorkspaceFilePreview: async ({
        relativePath,
      }: {
        workspaceId: string;
        relativePath: string;
      }) => ({
        ...makeTextPreview(relativePath, "const big = true;\n", "rev-big"),
        byteLength: 3 * 1024 * 1024,
      }),
      writeWorkspaceFile: async () => {
        throw new Error("unused");
      },
    };
    const overLimitStore = createWorkspaceFileEditorStore(overLimitTransport);
    await overLimitStore.getState().openFileTab({
      workspaceId: TEST_WORKSPACE.id,
      workspaceName: TEST_WORKSPACE.name,
      workspacePath: TEST_WORKSPACE.path,
      relativePath: "src/large-3m.ts",
    });
    const overLimitSnapshotStore = createWorkspaceFileEditorStore(
      overLimitTransport,
      { byRoot: overLimitStore.getState().byRoot },
    );
    const overLimitPaneHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: TEST_EXECUTION_ROOT,
        editorStore: overLimitSnapshotStore,
      }),
    );
    expect(overLimitPaneHtml).toContain("workspace-file-over-edit-limit-badge");
    expect(overLimitPaneHtml).toContain(
      "workspace-file-over-edit-limit-banner",
    );
    expect(overLimitPaneHtml).toContain(
      "workspace-file-over-edit-limit-open-external",
    );
    expect(overLimitPaneHtml).toContain("外部应用打开");
    expect(overLimitPaneHtml).not.toContain("workspace-file-edit-button");
  });
});
