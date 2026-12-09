/**
 * Static-markup UI and lifecycle integration tests for the workspace file editor:
 * - Multi-file tab bar indicators (dirty dot, conflict, missing, save error, close button)
 * - Calm 40px preview/edit header (tree collapse toggle, Edit gate, Save/Discard/Exit Edit states)
 * - Save error banner with traceable Pamu Error ID and Retry CTA, plus 16-tab / 16 MiB capacity notices
 * - Memory persistence of open tabs & unsaved buffers across same-workspace thread switches and side-pane collapse
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type Workspace,
  type WorkspaceFilePreview,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { CommandFailure } from "@/agent/errors";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  buildTabEditLifecycle,
  type FileTabEditState,
  getFileEditEligibility,
  type WorkspaceFileTabBase,
  type WorkspaceFileTabState,
} from "@/features/workspace-pane/file-editor/fileEditorModel";
import { createWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor/fileEditorStore";
import {
  WorkspaceFileLimitNoticeBanner,
  WorkspaceFileOverEditLimitBanner,
  WorkspaceFileSaveErrorBanner,
} from "@/features/workspace-pane/file-editor/WorkspaceFileEditorBanners";
import { WorkspaceFilePreviewHeader } from "@/features/workspace-pane/file-preview/WorkspaceFilePreviewHeader";
import { WorkspaceFileTabBar } from "@/features/workspace-pane/file-preview/WorkspaceFileTabBar";
import i18n from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore } from "@/state";

const TEST_WORKSPACE: Workspace = {
  id: "ws-ui-1",
  path: "/repo/pamu",
  name: "Pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
};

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
  overrides?: Partial<Extract<WorkspaceFilePreview, { kind: "text" }>>,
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
    revision: `rev-${relativePath}`,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
    ...overrides,
  };
}

// Builds a WorkspaceFileTabState fixture backed by a canonical FileTabEditState variant.
function makeTab(
  overrides: Partial<WorkspaceFileTabBase> &
    Pick<WorkspaceFileTabBase, "relativePath"> & {
      editState?: FileTabEditState;
    },
): WorkspaceFileTabState {
  const { editState = { kind: "clean" }, ...rest } = overrides;
  return {
    preview: makeTextPreview(overrides.relativePath, "const x = 1;\n"),
    loading: false,
    previewError: null,
    viewMode: "source",
    mode: "preview",
    wrapLines: false,
    baseContent: "const x = 1;\n",
    baseRevision: "rev-1",
    baseModifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
    draftContent: null,
    draftByteLength: 0,
    lastAccessedAt: 1,
    editorResetNonce: 0,
    ...rest,
    ...buildTabEditLifecycle(editState),
  };
}

afterEach(() => {
  useNavigationStore.setState({
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useLayoutStore.setState({
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
});

describe("WorkspaceFileTabBar UI", () => {
  test("renders file tabs with dirty dot, error indicator, conflict indicator, missing indicator, and close controls", async () => {
    const tabs: WorkspaceFileTabState[] = [
      makeTab({
        relativePath: "src/app.ts",
        editState: { kind: "dirty", saving: false },
      }),
      makeTab({
        relativePath: "src/broken.ts",
        editState: {
          kind: "save_error",
          error: { message: "Disk full", errorId: "err-1", code: "io_error" },
        },
      }),
      makeTab({
        relativePath: "src/conflicted.ts",
        editState: {
          kind: "conflict",
          saving: false,
          conflict: {
            currentRevision: "rev-2",
            currentByteLength: 10,
            currentModifiedUnixMs: 1_700_000_001_000,
            diskContent: {
              kind: "text",
              content: "agent\n",
              hasUtf8Bom: false,
              lineEnding: "lf",
            },
            detectedAt: 1_700_000_001_000,
            showingDiff: false,
          },
        },
      }),
      makeTab({
        relativePath: "src/deleted.ts",
        editState: {
          kind: "missing",
          dirty: true,
          saving: false,
          pathChange: { reason: "deleted", detectedAt: 1_700_000_002_000 },
        },
      }),
    ];

    const html = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFileTabBar, {
        tabs,
        activeTabPath: "src/app.ts",
        onSelectTab: () => {},
        onCloseTab: () => {},
      }),
    );

    expect(html).toContain("workspace-file-tab-bar");
    expect(html).toContain('data-slot="tabs"');
    expect(html).toContain('data-slot="tabs-list"');
    expect(html).toContain('role="tablist"');
    expect(html).toContain("file-tab-src/app.ts");
    expect(html).toContain("file-tab-dirty-dot");
    expect(html).toContain("file-tab-error-indicator");
    expect(html).toContain("file-tab-conflict-indicator");
    expect(html).toContain("file-tab-missing-indicator");
    expect(html).toContain("file-tab-close-src/app.ts");
    // Ensure tab trigger and close button remain siblings, never nested buttons.
    const tabTriggerMatch = html.match(
      /<button[^>]*role="tab"[^>]*>[\s\S]*?<\/button>/,
    );
    expect(tabTriggerMatch).not.toBeNull();
    expect(tabTriggerMatch?.[0].slice(1)).not.toContain("<button");
  });
});

describe("WorkspaceFilePreviewHeader UI", () => {
  const baseHeaderProps = {
    fileName: "app.ts",
    segments: ["src", "app.ts"],
    fileTreeCollapsed: false,
    onToggleFileTree: () => {},
    mode: "preview" as const,
    canEdit: true,
    overEditLimitReadOnly: false,
    dirty: false,
    saving: false,
    highLineMode: false,
    supportsModeToggle: false,
    viewMode: "source" as const,
    showingCodeView: true,
    wrapLines: false,
    canCopyContent: true,
    copied: false,
    platform: "windows" as const,
    onViewModeChange: () => {},
    onEnterEdit: () => {},
    onSave: () => {},
    onDiscard: () => {},
    onExitEdit: () => {},
    onToggleWrapLines: () => {},
    onCopyContent: () => {},
    onRevealInFileManager: () => {},
    onOpenExternal: () => {},
  };

  test("renders tree collapse toggle and gates Edit button vs over-2MiB read-only badge", async () => {
    const editableHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewHeader, baseHeaderProps),
    );
    expect(editableHtml).toContain("workspace-files-toggle-tree");
    expect(editableHtml).toContain("workspace-file-edit-button");
    expect(editableHtml).toContain("编辑");
    expect(editableHtml).not.toContain("workspace-file-over-edit-limit-badge");

    const overLimitHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFilePreviewHeader, {
        ...baseHeaderProps,
        fileTreeCollapsed: true,
        canEdit: false,
        overEditLimitReadOnly: true,
      }),
    );
    expect(overLimitHtml).toContain('aria-pressed="true"');
    expect(overLimitHtml).not.toContain("workspace-file-edit-button");
    expect(overLimitHtml).toContain("workspace-file-over-edit-limit-badge");
    expect(overLimitHtml).toContain("Read-only (&gt;2 MiB)");
  });

  test("renders Save, Discard, and Exit Edit controls in edit mode", async () => {
    const editHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFilePreviewHeader, {
        ...baseHeaderProps,
        mode: "edit",
        dirty: true,
      }),
    );
    expect(editHtml).toContain("workspace-file-save-button");
    expect(editHtml).toContain("workspace-file-discard-button");
    expect(editHtml).toContain("workspace-file-exit-edit-button");
    expect(editHtml).toContain("保存");
    expect(editHtml).toContain("放弃修改");
    expect(editHtml).toContain("退出编辑");
  });
});

describe("WorkspaceFileEditorBanners & memory persistence across shell transitions", () => {
  test("renders save error banner with Error ID, limit notice banner, and preserves buffers across thread switch & side-pane collapse", async () => {
    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview: async ({ relativePath }) => {
        if (relativePath === "src/huge.ts") {
          return makeTextPreview("src/huge.ts", "x".repeat(64), {
            byteLength: WORKSPACE_EDIT_MAX_BYTES + 1,
          });
        }
        return makeTextPreview(relativePath, "const a = 1;\n");
      },
      writeWorkspaceFile: async () => {
        throw new CommandFailure({
          code: "io_error",
          errorId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          message: "磁盘空间不足",
        });
      },
    });

    const rootKey = buildExecutionRootKey(TEST_WORKSPACE.id, null);
    await store.getState().openFileTab({
      workspaceId: TEST_WORKSPACE.id,
      workspaceName: TEST_WORKSPACE.name,
      workspacePath: TEST_WORKSPACE.path,
      relativePath: "src/huge.ts",
    });
    const hugeTab = store.getState().byRoot[rootKey]?.tabs[0];
    expect(getFileEditEligibility(hugeTab?.preview ?? null, "source")).toEqual({
      editable: false,
      reason: "exceeds_edit_limit",
    });

    await store.getState().openFileTab({
      workspaceId: TEST_WORKSPACE.id,
      workspaceName: TEST_WORKSPACE.name,
      workspacePath: TEST_WORKSPACE.path,
      relativePath: "src/app.ts",
    });
    store.getState().enterEditMode(rootKey, "src/app.ts");
    store
      .getState()
      .updateDraftContent(rootKey, "src/app.ts", "const a = 42;\n");
    await store.getState().saveTab(rootKey, "src/app.ts");

    const appTabWithError = store
      .getState()
      .byRoot[rootKey]?.tabs.find((t) => t.relativePath === "src/app.ts");
    if (!appTabWithError?.saveError) {
      throw new Error("expected saveError on src/app.ts");
    }

    const errorHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFileSaveErrorBanner, {
        error: appTabWithError.saveError,
        saving: false,
        onRetry: () => {},
        onDismiss: () => {},
      }),
    );
    expect(errorHtml).toContain("workspace-file-save-error-banner");
    expect(errorHtml).toContain("workspace-file-save-error-id");
    expect(errorHtml).toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee");
    expect(errorHtml).toContain("workspace-file-save-retry-button");

    const limitHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFileLimitNoticeBanner, {
        notice: {
          kind: "all_tabs_dirty",
          messageKey: "files.editorAllTabsDirtyNotice",
          params: { maxTabs: 16 },
        },
        onDismiss: () => {},
      }),
    );
    expect(limitHtml).toContain("workspace-files-limit-notice");
    expect(limitHtml).toContain("16");

    // Simulate same-workspace thread switch, right-pane tab switch, and collapsing/reopening side pane.
    useNavigationStore.getState().selectThread("thread-1", TEST_WORKSPACE.id);
    useLayoutStore.getState().setSidePaneOpen(true);
    useLayoutStore.getState().setSidePaneTab("changes");
    useNavigationStore.getState().selectThread("thread-2", TEST_WORKSPACE.id);
    useLayoutStore.getState().setSidePaneOpen(false);
    useLayoutStore.getState().setSidePaneOpen(true);
    useLayoutStore.getState().setSidePaneTab("files");

    // Open tabs, active tab, edit mode, and unsaved draft survive intact in memory.
    const slice = store.getState().byRoot[rootKey];
    expect(slice?.tabs.map((t) => t.relativePath)).toEqual([
      "src/huge.ts",
      "src/app.ts",
    ]);
    expect(slice?.activeTabPath).toBe("src/app.ts");
    const appTab = slice?.tabs.find((t) => t.relativePath === "src/app.ts");
    expect(appTab?.mode).toBe("edit");
    expect(appTab?.dirty).toBe(true);
    expect(appTab?.draftContent).toBe("const a = 42;\n");
  });

  test("renders semantic over-2 MiB read-only info banner with external-open CTA in zh-CN and en-US", async () => {
    const zhHtml = await renderInLocale(
      "zh-CN",
      createElement(WorkspaceFileOverEditLimitBanner, {
        byteLength: 3 * 1024 * 1024,
        onOpenExternal: () => {},
      }),
    );
    expect(zhHtml).toContain("workspace-file-over-edit-limit-banner");
    expect(zhHtml).toContain("workspace-file-over-edit-limit-open-external");
    expect(zhHtml).toContain("2 MiB");
    expect(zhHtml).toContain("用外部应用打开");

    const enHtml = await renderInLocale(
      "en-US",
      createElement(WorkspaceFileOverEditLimitBanner, {
        byteLength: 3 * 1024 * 1024,
        onOpenExternal: () => {},
      }),
    );
    expect(enHtml).toContain("workspace-file-over-edit-limit-banner");
    expect(enHtml).toContain("workspace-file-over-edit-limit-open-external");
    expect(enHtml).toContain("2 MiB");
    expect(enHtml).toContain("Open with External App");
  });
});
