/**
 * File Editing Acceptance Test Matrix:
 * 1. Four-Category 2 MiB Single-File Edit Limit Matrix
 *    (Normal / Interrupted save-failed + retry / Exact 2 MiB editable & savable / Over 2 MiB + 1 B read-only & write-rejected),
 *    including UTF-8 BOM & CRLF preservation and Markdown/SVG source-mode entry gating.
 * 2. Four-Category 16-Tab & 16 MiB Dirty-Buffer Budget Matrix
 *    (Normal multi-tab + collapsed file tree full-width editing / Interrupted cap recovery /
 *     Exact 16 clean tabs LRU eviction & exact 16 MiB dirty budget / 16 all-dirty rejection & >16 MiB dirty rejection).
 * 3. Full End-to-End File Editing Flows:
 *    - Read-only preview -> Edit -> CodeMirror 6 IME shortcut yield + Light/Dark semantic token parity
 *    - Concurrent Agent + user edit conflict preserving both versions + `<CodeView>` Diff resolution (Adopt Disk & Force Overwrite)
 *    - External delete/rename & directory-replacement recovery (Recreate vs Discard)
 *    - Same-workspace thread switch & side-pane collapse buffer survival
 *    - Unsaved buffer guards across dirty tab close, workspace switch/remove, safe exit (zero active turns + unsaved),
 *      and auto-update restart (including Save-all conflict abort + jump to offending tab).
 */
import { afterEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  type DesktopUpdateInstallOutcome,
  type DesktopUpdateState,
  type RuntimeExitSummary,
  type UnsavedFileBufferSummary,
  WORKSPACE_EDIT_MAX_BYTES,
  WORKSPACE_PREVIEW_MAX_BYTES,
  type Workspace,
  type WorkspaceDirectoriesChangedEvent,
  type WorkspaceFilePreview,
  type WorkspaceFileWriteResult,
  type WriteWorkspaceFileRequest,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  onWorkspaceDirectoriesChanged,
  readWorkspaceFilePreview,
  watchWorkspaceDirectories,
  writeWorkspaceFile,
} from "@/agent/client";
import { CommandFailure } from "@/agent/errors";
import {
  requestAppExit,
  subscribeExitPrompt,
  syncUnsavedBuffers,
} from "@/agent/shell";
import { resolveCodeViewThemeName } from "@/components/code-view/codeViewModel";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import { useUpdaterStore } from "@/features/updater/updaterStore";
import { createPamuCodeMirrorTheme } from "@/features/workspace-pane/file-editor/codeMirrorTheme";
import {
  handleCodeEditorKeydown,
  isTargetInsideCodeEditor,
} from "@/features/workspace-pane/file-editor/codeMirrorUtils";
import {
  getFileEditEligibility,
  MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT,
  MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT,
} from "@/features/workspace-pane/file-editor/fileEditorModel";
import {
  createWorkspaceFileEditorStore,
  useWorkspaceFileEditorStore,
} from "@/features/workspace-pane/file-editor/fileEditorStore";
import { buildConflictDiffModel } from "@/features/workspace-pane/unsaved-guard/fileConflictDiff";
import { createWorkspaceFileExternalSyncController } from "@/features/workspace-pane/unsaved-guard/fileExternalSync";
import { createUnsavedBuffersHostSync } from "@/features/workspace-pane/unsaved-guard/unsavedBuffersSync";
import { createUnsavedGuardStore } from "@/features/workspace-pane/unsaved-guard/unsavedGuardStore";
import i18n from "@/i18n";
import {
  deriveExecutionRootContext,
  type ExecutionRootContext,
} from "@/lib/executionRoot";
import { useLayoutStore, useNavigationStore, useNoticeStore } from "@/state";
import {
  createCommandFailure,
  createEventChannel,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "../updater/resetUpdaterStore";

// Shim Vite's `?worker` query import so Bun SSR tests can mount the real `<CodeView>` pipeline.
mock.module("@pierre/diffs/worker/worker.js?worker", () => ({
  default: class MockDiffsWorker {},
}));

const { WorkspaceFilePreviewPane } = await import(
  "@/features/workspace-pane/file-preview/WorkspaceFilePreviewPane"
);
const { WorkspaceFilesPane } = await import(
  "@/features/workspace-pane/WorkspaceFilesPane"
);

const TWO_MIB = 2 * 1024 * 1024;
const SIXTEEN_MIB = 16 * 1024 * 1024;

const WORKSPACE_ALPHA: Workspace = {
  id: "ws-editor-alpha",
  path: "/workspaces/alpha",
  name: "Alpha",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
};

const WORKSPACE_BETA: Workspace = {
  id: "ws-editor-beta",
  path: "/workspaces/beta",
  name: "Beta",
  available: true,
  isGitRepo: false,
  gitBranch: null,
  lastOpenedAt: 1_700_000_000_100,
};

function makeMainExecutionRoot(workspace: Workspace): ExecutionRootContext {
  const ctx = deriveExecutionRootContext({ workspace, thread: null });
  if (!ctx) throw new Error("Expected execution root");
  return ctx;
}

const ROOT_ALPHA = makeMainExecutionRoot(WORKSPACE_ALPHA);
const ROOT_BETA = makeMainExecutionRoot(WORKSPACE_BETA);

// Builds a deterministic text WorkspaceFilePreview fixture matching Rust preview metadata.
function makeTextPreview(
  relativePath: string,
  content: string,
  overrides?: Partial<Extract<WorkspaceFilePreview, { kind: "text" }>>,
): Extract<WorkspaceFilePreview, { kind: "text" }> {
  const utf8Bytes = new TextEncoder().encode(content).byteLength;
  const hasBom = overrides?.hasUtf8Bom ?? false;
  const ext = relativePath.includes(".")
    ? (relativePath.split(".").pop()?.toLowerCase() ?? null)
    : null;
  return {
    kind: "text",
    relativePath,
    content,
    byteLength: utf8Bytes + (hasBom ? 3 : 0),
    lineCount: content
      .split(/\r?\n/)
      .filter((_, idx, arr) => idx < arr.length - 1 || Boolean(arr[idx]))
      .length,
    truncated: false,
    limitBytes: WORKSPACE_PREVIEW_MAX_BYTES,
    extension: ext,
    revision: null,
    modifiedUnixMs: 1_700_000_000_000,
    hasUtf8Bom: false,
    lineEnding: "lf",
    ...overrides,
  };
}

// Builds a deterministic downloaded DesktopUpdateState fixture for update-restart guard scenarios.
function makeDownloadedUpdateState(): DesktopUpdateState {
  return {
    status: "downloaded",
    currentVersion: "0.1.0",
    availableVersion: "0.2.0",
    downloadedVersion: "0.2.0",
    releaseNotes: "- Workspace file editing",
    releaseDate: "2026-11-28T00:00:00Z",
    downloadUrl: null,
    inAppUpdateSupported: true,
    packagingKind: "nsis",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
  };
}

// Creates a synthetic KeyboardEvent for IME-safe shortcut verification.
function makeKeyboardEvent(overrides: Partial<KeyboardEvent> = {}) {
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

// Renders a React element under I18nextProvider + TooltipProvider for static-markup verification.
async function renderMarkup(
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

// Computes a deterministic hex revision fingerprint for an in-memory text preview.
function computeTestFileRevision(
  content: string,
  hasUtf8Bom: boolean,
  lineEnding: "lf" | "crlf",
): string {
  let hash = 2166136261;
  const material = `${hasUtf8Bom ? "bom:" : "nobom:"}${lineEnding}:${content}`;
  for (let i = 0; i < material.length; i += 1) {
    hash ^= material.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash.toString(16).padStart(8, "0").repeat(8);
}

// Creates a scoped per-test in-memory file, watcher, exit, and updater transport harness.
function createEditorAcceptanceHarness(
  initialFilesByWorkspace: Record<string, Record<string, WorkspaceFilePreview>>,
) {
  const encoder = new TextEncoder();
  const filesByWorkspace = new Map<string, Map<string, WorkspaceFilePreview>>();
  let watchedDirs: { workspaceId: string | null; relativeDirs: string[] } = {
    workspaceId: null,
    relativeDirs: [],
  };
  let unsavedBuffers: UnsavedFileBufferSummary[] = [];
  let writeOverride:
    | ((
        request: WriteWorkspaceFileRequest,
        fallback: (
          req: WriteWorkspaceFileRequest,
        ) => Promise<WorkspaceFileWriteResult>,
      ) => Promise<WorkspaceFileWriteResult>)
    | null = null;
  let installUpdateOverride:
    | ((options?: {
        confirmed?: boolean;
      }) => Promise<DesktopUpdateInstallOutcome>)
    | null = null;

  const dirsChangedChannel =
    createEventChannel<WorkspaceDirectoriesChangedEvent>();
  const exitPromptChannel = createEventChannel<RuntimeExitSummary>();

  // Normalizes a text preview so every stored text file has a deterministic CAS revision.
  const normalizePreview = (
    preview: WorkspaceFilePreview,
  ): WorkspaceFilePreview => {
    if (preview.kind !== "text" || preview.revision !== null) {
      return preview;
    }
    return {
      ...preview,
      revision: computeTestFileRevision(
        preview.content,
        preview.hasUtf8Bom,
        preview.lineEnding,
      ),
    };
  };

  // Replaces the seeded file map for one workspace during a test run.
  const setWorkspaceFiles = (
    workspaceId: string,
    fileMap: Record<string, WorkspaceFilePreview>,
  ): void => {
    const next = new Map<string, WorkspaceFilePreview>();
    for (const [relPath, preview] of Object.entries(fileMap)) {
      next.set(relPath, normalizePreview(preview));
    }
    filesByWorkspace.set(workspaceId, next);
  };

  for (const [workspaceId, fileMap] of Object.entries(
    initialFilesByWorkspace,
  )) {
    setWorkspaceFiles(workspaceId, fileMap);
  }

  // Executes default in-memory optimistic-locked write semantics matching Rust bounds.
  const defaultWrite = async (
    request: WriteWorkspaceFileRequest,
  ): Promise<WorkspaceFileWriteResult> => {
    const wsMap =
      filesByWorkspace.get(request.workspaceId) ??
      new Map<string, WorkspaceFilePreview>();
    filesByWorkspace.set(request.workspaceId, wsMap);

    const normalizedContent =
      request.lineEnding === "crlf"
        ? request.content.replace(/\r?\n/g, "\r\n")
        : request.content.replace(/\r\n/g, "\n");
    const totalBytes =
      encoder.encode(normalizedContent).byteLength +
      (request.hasUtf8Bom ? 3 : 0);
    if (totalBytes > WORKSPACE_EDIT_MAX_BYTES) {
      throw createCommandFailure(
        "workspace_file_too_large",
        "File exceeds 2 MiB edit limit",
      );
    }

    const existing = wsMap.get(request.relativePath);
    if (!existing && !request.allowCreateIfMissing) {
      return {
        kind: "path_changed",
        relativePath: request.relativePath,
        reason: "deleted",
      };
    }
    if (
      existing &&
      existing.kind === "text" &&
      !request.force &&
      request.expectedRevision !== null &&
      existing.revision !== request.expectedRevision
    ) {
      return {
        kind: "conflict",
        relativePath: request.relativePath,
        currentRevision: existing.revision ?? "",
        currentByteLength: existing.byteLength,
        currentModifiedUnixMs: existing.modifiedUnixMs,
        diskContent: {
          kind: "text",
          content: existing.content,
          hasUtf8Bom: existing.hasUtf8Bom,
          lineEnding: existing.lineEnding,
        },
      };
    }

    const revision = computeTestFileRevision(
      normalizedContent,
      request.hasUtf8Bom,
      request.lineEnding,
    );
    const updated = makeTextPreview(request.relativePath, normalizedContent, {
      byteLength: totalBytes,
      hasUtf8Bom: request.hasUtf8Bom,
      lineEnding: request.lineEnding,
      revision,
      modifiedUnixMs: Date.now(),
    });
    wsMap.set(request.relativePath, updated);
    return {
      kind: "saved",
      relativePath: request.relativePath,
      revision,
      byteLength: totalBytes,
      modifiedUnixMs: updated.modifiedUnixMs,
      hasUtf8Bom: request.hasUtf8Bom,
      lineEnding: request.lineEnding,
    };
  };

  installTestTransports({
    agent: {
      readWorkspaceFilePreview: async ({ workspaceId, relativePath }) => {
        const hit = filesByWorkspace.get(workspaceId)?.get(relativePath);
        if (!hit) {
          throw createCommandFailure(
            "workspace_entry_not_found",
            `Missing workspace file: ${relativePath}`,
          );
        }
        return hit;
      },
      writeWorkspaceFile: async (request) => {
        if (writeOverride) {
          return writeOverride(request, defaultWrite);
        }
        return defaultWrite(request);
      },
      watchWorkspaceDirectories: async ({ workspaceId, relativeDirs }) => {
        watchedDirs = {
          workspaceId,
          relativeDirs: [...new Set(relativeDirs)],
        };
      },
      onWorkspaceDirectoriesChanged: dirsChangedChannel.subscribe,
    },
    shell: {
      syncUnsavedBuffers: async (buffers) => {
        unsavedBuffers = [...buffers];
      },
      subscribeExitPrompt: exitPromptChannel.subscribe,
      requestAppExit: async () => {
        exitPromptChannel.emit({
          shuttingDown: false,
          activeTurns: [],
          pendingInteractions: [],
          unsavedFiles: [...unsavedBuffers],
          activeGitDeliveries: [],
          activeCompactions: [],
        });
      },
      cancelAppExit: async () => {},
      installUpdateAndRestart: async (options) => {
        if (!installUpdateOverride) {
          throw new Error("installUpdateAndRestart override not configured");
        }
        return installUpdateOverride(options);
      },
    },
  });

  return {
    setWorkspaceFiles,
    emitDirsChanged: dirsChangedChannel.emit,
    getWatchedDirs: () => watchedDirs,
    getUnsavedBuffers: () => unsavedBuffers,
    setWriteOverride: (handler: typeof writeOverride) => {
      writeOverride = handler;
    },
    setInstallUpdateAndRestart: (handler: typeof installUpdateOverride) => {
      installUpdateOverride = handler;
    },
  };
}

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
  useWorkspaceFileEditorStore.getState().resetForTests();
  useLifecycleStore.setState({
    exitPrompt: null,
    exitSettling: false,
    exitSaving: false,
  });
  useNavigationStore.setState({
    activeView: "home",
    activeWorkspaceId: null,
    activeThreadId: null,
  });
  useLayoutStore.setState({
    sidePaneOpen: false,
    sidePaneTab: "files",
  });
  useNoticeStore.getState().reset();
});

describe("Four-Category 2 MiB Single-File Edit Limit Matrix", () => {
  test("Normal: preview -> Edit -> BOM/CRLF preservation + Markdown/SVG source gate -> explicit Save", async () => {
    expect(WORKSPACE_EDIT_MAX_BYTES).toBe(TWO_MIB);

    createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/bom_crlf.ts": makeTextPreview(
          "src/bom_crlf.ts",
          "export const greeting = '你好';\r\nexport const v = 1;\r\n",
          { hasUtf8Bom: true, lineEnding: "crlf" },
        ),
        "docs/guide.md": makeTextPreview("docs/guide.md", "# 指南\n正文\n"),
        "assets/logo.svg": makeTextPreview(
          "assets/logo.svg",
          '<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>',
        ),
      },
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });

    // 1. UTF-8 BOM + CRLF code file starts in read-only preview, enters edit mode, and saves preserving BOM + CRLF.
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/bom_crlf.ts",
    });
    const initialTab = store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(initialTab?.mode).toBe("preview");
    expect(initialTab?.hasUtf8Bom).toBe(true);
    expect(initialTab?.lineEnding).toBe("crlf");

    expect(
      store.getState().enterEditMode(ROOT_ALPHA.rootKey, "src/bom_crlf.ts"),
    ).toEqual({ ok: true });
    // Editor emits LF-normalized text; writer restores UTF-8 BOM and CRLF.
    expect(
      store
        .getState()
        .updateDraftContent(
          ROOT_ALPHA.rootKey,
          "src/bom_crlf.ts",
          "export const greeting = '你好，世界';\nexport const v = 2;\n",
        ),
    ).toBe(true);
    const saved = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "src/bom_crlf.ts");
    expect(saved.kind).toBe("saved");
    if (saved.kind === "saved") {
      expect(saved.result.hasUtf8Bom).toBe(true);
      expect(saved.result.lineEnding).toBe("crlf");
    }

    const persisted = await readWorkspaceFilePreview({
      workspaceId: WORKSPACE_ALPHA.id,
      relativePath: "src/bom_crlf.ts",
    });
    expect(persisted.kind).toBe("text");
    if (persisted.kind === "text") {
      expect(persisted.hasUtf8Bom).toBe(true);
      expect(persisted.lineEnding).toBe("crlf");
      expect(persisted.content).toBe(
        "export const greeting = '你好，世界';\r\nexport const v = 2;\r\n",
      );
    }

    // 2. Markdown & SVG start in rendered preview (Edit gated until switched to source).
    for (const relPath of ["docs/guide.md", "assets/logo.svg"]) {
      await store.getState().openFileTab({
        workspaceId: WORKSPACE_ALPHA.id,
        workspaceName: WORKSPACE_ALPHA.name,
        workspacePath: WORKSPACE_ALPHA.path,
        relativePath: relPath,
      });
      expect(
        store.getState().enterEditMode(ROOT_ALPHA.rootKey, relPath),
      ).toEqual({ ok: false, reason: "not_editable" });
      store.getState().setTabViewMode(ROOT_ALPHA.rootKey, relPath, "source");
      expect(
        store.getState().enterEditMode(ROOT_ALPHA.rootKey, relPath),
      ).toEqual({ ok: true });
    }
  });

  test("Interrupted / Save-Failed + Retry: preserves draft & Error ID on write failure and recovers on retry", async () => {
    const harness = createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/retry.ts": makeTextPreview(
          "src/retry.ts",
          "export const n = 1;\n",
        ),
      },
    });

    let failOnce = true;
    harness.setWriteOverride(async (request, fallback) => {
      if (failOnce) {
        failOnce = false;
        throw new CommandFailure({
          code: "io_error",
          errorId: "11112222-3333-4444-8555-666677778888",
          message: "文件为只读或被占用，写入失败",
        });
      }
      harness.setWriteOverride(null);
      return fallback(request);
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/retry.ts",
    });
    store.getState().enterEditMode(ROOT_ALPHA.rootKey, "src/retry.ts");
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "src/retry.ts",
        "export const n = 99;\n",
      );

    // First save fails: draft content, edit mode, and dirty flag stay intact alongside traceable Error ID.
    const failedOutcome = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "src/retry.ts");
    expect(failedOutcome.kind).toBe("error");
    const tabAfterFailure =
      store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(tabAfterFailure?.dirty).toBe(true);
    expect(tabAfterFailure?.mode).toBe("edit");
    expect(tabAfterFailure?.draftContent).toBe("export const n = 99;\n");
    expect(tabAfterFailure?.saveError?.errorId).toBe(
      "11112222-3333-4444-8555-666677778888",
    );

    // In-place retry succeeds and clears dirty state & error banner.
    const retryOutcome = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "src/retry.ts");
    expect(retryOutcome.kind).toBe("saved");
    const tabAfterRetry = store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(tabAfterRetry?.dirty).toBe(false);
    expect(tabAfterRetry?.saveError).toBeNull();
    expect(tabAfterRetry?.baseContent).toBe("export const n = 99;\n");
  });

  test("Exact Upper Bound (2 MiB = 2,097,152 B) editable & savable; Over Upper Bound (2 MiB + 1 B) read-only & write-rejected", async () => {
    const exact2MContent = "a".repeat(TWO_MIB);
    const exact2MEdited = `z${exact2MContent.slice(1)}`;
    // Exact 2 MiB including 3-byte UTF-8 BOM (3 + (2 MiB - 3) = 2 MiB).
    const exact2MBomBody = "b".repeat(TWO_MIB - 3);
    const exact2MBomEdited = `y${exact2MBomBody.slice(1)}`;
    const over2MContent = "c".repeat(TWO_MIB + 1);

    createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "data/exact_2m.txt": makeTextPreview(
          "data/exact_2m.txt",
          exact2MContent,
          { byteLength: TWO_MIB },
        ),
        "data/exact_2m_bom.txt": makeTextPreview(
          "data/exact_2m_bom.txt",
          exact2MBomBody,
          { byteLength: TWO_MIB, hasUtf8Bom: true, lineEnding: "lf" },
        ),
        "data/over_2m_plus_1.txt": makeTextPreview(
          "data/over_2m_plus_1.txt",
          over2MContent,
          { byteLength: TWO_MIB + 1 },
        ),
      },
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });

    // 1. Exact 2 MiB plain file enters edit mode and saves cleanly.
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "data/exact_2m.txt",
    });
    const exactTab = store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(getFileEditEligibility(exactTab?.preview ?? null, "source")).toEqual(
      {
        editable: true,
      },
    );
    expect(
      store.getState().enterEditMode(ROOT_ALPHA.rootKey, "data/exact_2m.txt"),
    ).toEqual({ ok: true });
    expect(
      store
        .getState()
        .updateDraftContent(
          ROOT_ALPHA.rootKey,
          "data/exact_2m.txt",
          exact2MEdited,
        ),
    ).toBe(true);
    const savedExact = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "data/exact_2m.txt");
    expect(savedExact.kind).toBe("saved");
    if (savedExact.kind === "saved") {
      expect(savedExact.result.byteLength).toBe(TWO_MIB);
    }

    // 2. Exact 2 MiB file with UTF-8 BOM saves cleanly at 2,097,152 bytes, and +1 byte is rejected by write boundary.
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "data/exact_2m_bom.txt",
    });
    expect(
      store
        .getState()
        .enterEditMode(ROOT_ALPHA.rootKey, "data/exact_2m_bom.txt"),
    ).toEqual({ ok: true });
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "data/exact_2m_bom.txt",
        exact2MBomEdited,
      );
    const savedExactBom = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "data/exact_2m_bom.txt");
    expect(savedExactBom.kind).toBe("saved");
    if (savedExactBom.kind === "saved") {
      expect(savedExactBom.result.byteLength).toBe(TWO_MIB);
      expect(savedExactBom.result.hasUtf8Bom).toBe(true);
    }

    // Growing the 2 MiB BOM file by 1 byte -> save rejected with WORKSPACE_FILE_TOO_LARGE without corrupting disk.
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "data/exact_2m_bom.txt",
        `${exact2MBomEdited}!`,
      );
    const rejectedOver = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "data/exact_2m_bom.txt");
    expect(rejectedOver.kind).toBe("error");
    if (rejectedOver.kind === "error") {
      expect(rejectedOver.error.code).toBe("workspace_file_too_large");
    }
    const stillExactDisk = await readWorkspaceFilePreview({
      workspaceId: WORKSPACE_ALPHA.id,
      relativePath: "data/exact_2m_bom.txt",
    });
    expect(stillExactDisk.byteLength).toBe(TWO_MIB);

    // 3. 2 MiB + 1 byte file opens in read-only preview, fails edit eligibility, hides Edit button, and shows (>2 MiB) badge.
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "data/over_2m_plus_1.txt",
    });
    const overTab = store
      .getState()
      .byRoot[ROOT_ALPHA.rootKey]?.tabs.find(
        (t) => t.relativePath === "data/over_2m_plus_1.txt",
      );
    expect(overTab?.preview?.kind).toBe("text");
    expect(overTab?.preview?.byteLength).toBe(TWO_MIB + 1);
    expect(getFileEditEligibility(overTab?.preview ?? null, "source")).toEqual({
      editable: false,
      reason: "exceeds_edit_limit",
    });
    expect(
      store
        .getState()
        .enterEditMode(ROOT_ALPHA.rootKey, "data/over_2m_plus_1.txt"),
    ).toEqual({ ok: false, reason: "not_editable" });

    // Static markup confirms read-only (>2 MiB) badge is shown and Edit button is absent.
    const snapshotStore = createWorkspaceFileEditorStore(
      { readWorkspaceFilePreview, writeWorkspaceFile },
      { byRoot: store.getState().byRoot },
    );
    const overHtml = await renderMarkup(
      "en-US",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: ROOT_ALPHA,
        editorStore: snapshotStore,
      }),
    );
    expect(overHtml).toContain("workspace-file-over-edit-limit-badge");
    expect(overHtml).not.toContain("workspace-file-edit-button");
  });
});

describe("Four-Category 16-Tab & 16 MiB Dirty-Buffer Budget Matrix", () => {
  test("Normal: multi-tab switching + collapsed file tree full-width editing renders without tree split", async () => {
    createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/one.ts": makeTextPreview("src/one.ts", "export const one = 1;\n"),
        "src/two.ts": makeTextPreview("src/two.ts", "export const two = 2;\n"),
      },
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/one.ts",
    });
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/two.ts",
    });
    store.getState().setFileTreeCollapsed(true);

    // Zustand v5 `renderToStaticMarkup` reads `getInitialState()`, so snapshot transitioned state for SSR assertions.
    const collapsedSnapshotStore = createWorkspaceFileEditorStore(
      { readWorkspaceFilePreview, writeWorkspaceFile },
      {
        fileTreeCollapsed: store.getState().fileTreeCollapsed,
        byRoot: store.getState().byRoot,
      },
    );
    const collapsedHtml = await renderMarkup(
      "zh-CN",
      createElement(WorkspaceFilesPane, {
        executionRoot: ROOT_ALPHA,
        editorStore: collapsedSnapshotStore,
      }),
    );
    expect(collapsedHtml).toContain('data-tree-collapsed="true"');
    expect(collapsedHtml).not.toContain("workspace-files-refresh");
    expect(collapsedHtml).toContain("workspace-file-tab-bar");
    expect(collapsedHtml).toContain("file-tab-src/one.ts");
    expect(collapsedHtml).toContain("file-tab-src/two.ts");
  });

  test("Exact 16 clean tabs LRU eviction, 16 all-dirty rejection + recovery, and exact 16 MiB vs 16 MiB + 1 B dirty budget", async () => {
    expect(MAX_OPEN_FILE_TABS_PER_EXECUTION_ROOT).toBe(16);
    expect(MAX_DIRTY_BUFFER_TOTAL_BYTES_PER_EXECUTION_ROOT).toBe(SIXTEEN_MIB);

    const fixtures: Record<string, WorkspaceFilePreview> = {};
    for (let i = 0; i < 18; i += 1) {
      const path = `src/tab-${String(i).padStart(2, "0")}.ts`;
      fixtures[path] = makeTextPreview(path, `export const id = ${i};\n`);
    }
    const tabHarness = createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: fixtures,
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });

    // 1. Exact 16 clean tabs open -> touch tab-00 -> opening tab #17 evicts tab-01 (LRU clean).
    for (let i = 0; i < 16; i += 1) {
      const path = `src/tab-${String(i).padStart(2, "0")}.ts`;
      const opened = await store.getState().openFileTab({
        workspaceId: WORKSPACE_ALPHA.id,
        workspaceName: WORKSPACE_ALPHA.name,
        workspacePath: WORKSPACE_ALPHA.path,
        relativePath: path,
      });
      expect(opened.opened).toBe(true);
    }
    store.getState().selectTab(ROOT_ALPHA.rootKey, "src/tab-00.ts");

    const tab17 = await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/tab-16.ts",
    });
    expect(tab17).toEqual({
      opened: true,
      relativePath: "src/tab-16.ts",
      evictedPath: "src/tab-01.ts",
    });
    const currentTabs =
      store
        .getState()
        .byRoot[ROOT_ALPHA.rootKey]?.tabs.map((t) => t.relativePath) ?? [];
    expect(currentTabs).toHaveLength(16);
    expect(currentTabs).toContain("src/tab-00.ts");
    expect(currentTabs).toContain("src/tab-16.ts");
    expect(currentTabs).not.toContain("src/tab-01.ts");

    // 2. All 16 tabs dirty -> opening tab #17 is rejected with clear notice; saving one recovers cleanly.
    for (const path of currentTabs) {
      expect(store.getState().enterEditMode(ROOT_ALPHA.rootKey, path).ok).toBe(
        true,
      );
      expect(
        store
          .getState()
          .updateDraftContent(ROOT_ALPHA.rootKey, path, `// dirty ${path}\n`),
      ).toBe(true);
    }
    const rejected17 = await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/tab-17.ts",
    });
    expect(rejected17).toEqual({ opened: false, reason: "all_tabs_dirty" });
    expect(store.getState().byRoot[ROOT_ALPHA.rootKey]?.notice).toEqual({
      kind: "all_tabs_dirty",
      messageKey: "files.editorAllTabsDirtyNotice",
      params: { maxTabs: 16 },
    });

    // Interrupted recovery: saving tab-02 makes it clean so tab-17 can now open cleanly by evicting tab-02.
    expect(
      (await store.getState().saveTab(ROOT_ALPHA.rootKey, "src/tab-02.ts"))
        .kind,
    ).toBe("saved");
    const recovered17 = await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/tab-17.ts",
    });
    expect(recovered17).toEqual({
      opened: true,
      relativePath: "src/tab-17.ts",
      evictedPath: "src/tab-02.ts",
    });

    // 3. Exact 16 MiB total dirty buffer budget (8 x 2 MiB) accepted; 16 MiB + 1 B & 9th edit rejected.
    const twoMChunk = "m".repeat(TWO_MIB);
    const budgetFixtures: Record<string, WorkspaceFilePreview> = {};
    for (let i = 0; i < 9; i += 1) {
      budgetFixtures[`buf/b-${i}.txt`] = makeTextPreview(
        `buf/b-${i}.txt`,
        twoMChunk,
        { byteLength: TWO_MIB },
      );
    }
    tabHarness.setWorkspaceFiles(WORKSPACE_BETA.id, budgetFixtures);
    const budgetStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });

    for (let i = 0; i < 8; i += 1) {
      const path = `buf/b-${i}.txt`;
      await budgetStore.getState().openFileTab({
        workspaceId: WORKSPACE_BETA.id,
        workspaceName: WORKSPACE_BETA.name,
        workspacePath: WORKSPACE_BETA.path,
        relativePath: path,
      });
      expect(
        budgetStore.getState().enterEditMode(ROOT_BETA.rootKey, path),
      ).toEqual({
        ok: true,
      });
      expect(
        budgetStore
          .getState()
          .updateDraftContent(
            ROOT_BETA.rootKey,
            path,
            `n${twoMChunk.slice(1)}`,
          ),
      ).toBe(true);
    }
    expect(
      budgetStore.getState().getTotalDirtyBytesForRoot(ROOT_BETA.rootKey),
    ).toBe(SIXTEEN_MIB);

    // 16 MiB + 1 byte edit rejected without corrupting existing 16 MiB drafts.
    expect(
      budgetStore
        .getState()
        .updateDraftContent(ROOT_BETA.rootKey, "buf/b-0.txt", `${twoMChunk}1`),
    ).toBe(false);
    expect(budgetStore.getState().byRoot[ROOT_BETA.rootKey]?.notice?.kind).toBe(
      "dirty_budget_exceeded",
    );

    // Entering edit mode on a 9th 2 MiB file is rejected with `dirty_budget_exceeded`.
    await budgetStore.getState().openFileTab({
      workspaceId: WORKSPACE_BETA.id,
      workspaceName: WORKSPACE_BETA.name,
      workspacePath: WORKSPACE_BETA.path,
      relativePath: "buf/b-8.txt",
    });
    expect(
      budgetStore.getState().enterEditMode(ROOT_BETA.rootKey, "buf/b-8.txt"),
    ).toEqual({ ok: false, reason: "dirty_budget_exceeded" });

    // Discarding one 2 MiB dirty buffer frees budget so the 9th file can enter edit mode cleanly.
    budgetStore.getState().discardTabChanges(ROOT_BETA.rootKey, "buf/b-0.txt");
    expect(
      budgetStore.getState().enterEditMode(ROOT_BETA.rootKey, "buf/b-8.txt"),
    ).toEqual({ ok: true });
  });
});

describe("End-to-End File Editing Flows — IME, Dual Theme, Conflict Diff, Path Recovery & Unsaved Guards", () => {
  test("verifies CodeMirror 6 IME shortcut yield and Light/Dark App.css semantic token parity", () => {
    let saves = 0;
    let finds = 0;

    // CJK IME composition (isComposing=true and keyCode=229) must yield Mod+S / Mod+F without preventDefault.
    for (const flags of [
      { isComposing: true, keyCode: 0 },
      { isComposing: false, keyCode: 229 },
    ]) {
      for (const key of ["s", "f"]) {
        const { event, wasPrevented } = makeKeyboardEvent({
          key,
          ctrlKey: true,
          ...flags,
        });
        expect(
          handleCodeEditorKeydown({
            event,
            platform: "windows",
            onSave: () => {
              saves += 1;
            },
            onOpenFind: () => {
              finds += 1;
            },
          }),
        ).toBe(true);
        expect(wasPrevented()).toBe(false);
      }
    }
    expect(saves).toBe(0);
    expect(finds).toBe(0);

    // Non-composing Mod+S (Windows Ctrl+S) and Mod+F (macOS Cmd+F) trigger cleanly.
    const winSave = makeKeyboardEvent({ key: "s", ctrlKey: true });
    expect(
      handleCodeEditorKeydown({
        event: winSave.event,
        platform: "windows",
        onSave: () => {
          saves += 1;
        },
        onOpenFind: () => {
          finds += 1;
        },
      }),
    ).toBe(true);
    expect(winSave.wasPrevented()).toBe(true);
    expect(saves).toBe(1);

    const macFind = makeKeyboardEvent({ key: "f", metaKey: true });
    expect(
      handleCodeEditorKeydown({
        event: macFind.event,
        platform: "macos",
        onSave: () => {
          saves += 1;
        },
        onOpenFind: () => {
          finds += 1;
        },
      }),
    ).toBe(true);
    expect(macFind.wasPrevented()).toBe(true);
    expect(finds).toBe(1);

    expect(
      isTargetInsideCodeEditor({
        closest: (selector: string) =>
          selector === '[data-code-editor="true"]' ? {} : null,
      }),
    ).toBe(true);

    // Dual-theme parity: Light & Dark CM6 themes build cleanly, contain zero bare hex/rgb colors,
    // and every referenced `--editor-*` / `--syntax-*` variable is defined in BOTH `:root` and `.dark` of App.css.
    expect(createPamuCodeMirrorTheme("light")).toBeTruthy();
    expect(createPamuCodeMirrorTheme("dark")).toBeTruthy();
    expect(resolveCodeViewThemeName("light")).toBe("pierre-light");
    expect(resolveCodeViewThemeName("dark")).toBe("pierre-dark");

    const cmThemeSrc = readFileSync(
      resolve(
        import.meta.dir,
        "../../../ui/features/workspace-pane/file-editor/codeMirrorTheme.ts",
      ),
      "utf8",
    );
    const appCssSrc = readFileSync(
      resolve(import.meta.dir, "../../../ui/App.css"),
      "utf8",
    );
    expect(cmThemeSrc).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cmThemeSrc).not.toMatch(/\brgba?\(/);

    const rootBlock = appCssSrc.match(/:root\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    const darkBlock = appCssSrc.match(/\.dark\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    const referencedVars = new Set(
      Array.from(
        cmThemeSrc.matchAll(/var\((--(?:editor|syntax)-[a-z0-9-]+)\)/g),
        (match) => match[1],
      ),
    );
    expect(referencedVars.size).toBeGreaterThanOrEqual(15);
    for (const cssVar of referencedVars) {
      expect(rootBlock).toContain(`${cssVar}:`);
      expect(darkBlock).toContain(`${cssVar}:`);
    }
  });

  test("handles concurrent Agent + user edit conflict preserving both versions, inline CodeView Diff, Adopt Disk & Force Overwrite", async () => {
    const initialContent =
      "export const owner = 'initial';\nexport const n = 1;\n";
    const harness = createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/shared.ts": makeTextPreview("src/shared.ts", initialContent),
        "nested/clean.ts": makeTextPreview(
          "nested/clean.ts",
          "export const c = 1;\n",
        ),
      },
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });

    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "nested/clean.ts",
    });
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/shared.ts",
    });
    store.getState().enterEditMode(ROOT_ALPHA.rootKey, "src/shared.ts");
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "src/shared.ts",
        "export const owner = 'user';\nexport const n = 1;\n",
      );

    // Mount real external sync controller watching unexpanded parent dirs of open/dirty tabs.
    const fireTurnTerminalRef: { current: (() => void) | null } = {
      current: null,
    };
    const controller = createWorkspaceFileExternalSyncController({
      executionRoot: ROOT_ALPHA,
      editorStore: store,
      getExpandedDirs: () => new Set<string>(),
      watchDirectories: watchWorkspaceDirectories,
      subscribeDirectoriesChanged: onWorkspaceDirectoriesChanged,
      subscribeWindowFocus: () => () => {},
      subscribeTurnTerminal: (listener) => {
        fireTurnTerminalRef.current = listener;
        return () => {
          fireTurnTerminalRef.current = null;
        };
      },
    });
    await controller.start();

    // Unexpanded parent dirs (`src`, `nested`) are watched alongside root `""`.
    expect(harness.getWatchedDirs().relativeDirs).toContain("src");
    expect(harness.getWatchedDirs().relativeDirs).toContain("nested");

    // Agent writes both files on disk concurrently while user holds dirty draft in src/shared.ts.
    harness.setWorkspaceFiles(WORKSPACE_ALPHA.id, {
      "nested/clean.ts": makeTextPreview(
        "nested/clean.ts",
        "export const c = 2;\n",
      ),
      "src/shared.ts": makeTextPreview(
        "src/shared.ts",
        "export const owner = 'agent';\nexport const n = 1;\n",
      ),
    });

    // Watcher notification reloads clean tab silently; turn terminal detects dirty conflict.
    harness.emitDirsChanged({
      workspaceId: WORKSPACE_ALPHA.id,
      worktreePath: null,
      executionRootKey: "",
      relativeDirs: ["nested"],
    });
    fireTurnTerminalRef.current?.();
    await controller.flushPendingRechecks();

    const cleanTab = store
      .getState()
      .byRoot[ROOT_ALPHA.rootKey]?.tabs.find(
        (t) => t.relativePath === "nested/clean.ts",
      );
    expect(cleanTab?.baseContent).toBe("export const c = 2;\n");
    expect(cleanTab?.loading).toBe(false);

    const conflictedTab = store
      .getState()
      .byRoot[ROOT_ALPHA.rootKey]?.tabs.find(
        (t) => t.relativePath === "src/shared.ts",
      );
    expect(conflictedTab?.dirty).toBe(true);
    expect(conflictedTab?.draftContent).toBe(
      "export const owner = 'user';\nexport const n = 1;\n",
    );
    expect(conflictedTab?.conflict?.diskContent).toEqual({
      kind: "text",
      content: "export const owner = 'agent';\nexport const n = 1;\n",
      hasUtf8Bom: false,
      lineEnding: "lf",
    });

    // Build inline `<CodeView>` conflict diff model and verify rendered Diff surface.
    if (!conflictedTab?.conflict || conflictedTab.draftContent === null) {
      throw new Error("expected active conflict state");
    }
    const diffModel = buildConflictDiffModel({
      relativePath: "src/shared.ts",
      conflict: conflictedTab.conflict,
      draftContent: conflictedTab.draftContent,
    });
    expect(diffModel.kind).toBe("code_diff");
    if (diffModel.kind === "code_diff") {
      expect(diffModel.fallbackPatch).toContain(
        "-export const owner = 'agent';",
      );
      expect(diffModel.fallbackPatch).toContain(
        "+export const owner = 'user';",
      );
    }

    store
      .getState()
      .setTabShowingConflictDiff(ROOT_ALPHA.rootKey, "src/shared.ts", true);
    const conflictSnapshotStore = createWorkspaceFileEditorStore(
      { readWorkspaceFilePreview, writeWorkspaceFile },
      { byRoot: store.getState().byRoot },
    );
    const conflictDiffHtml = await renderMarkup(
      "zh-CN",
      createElement(WorkspaceFilePreviewPane, {
        executionRoot: ROOT_ALPHA,
        editorStore: conflictSnapshotStore,
      }),
    );
    expect(conflictDiffHtml).toContain("workspace-file-conflict-banner");
    expect(conflictDiffHtml).toContain("workspace-file-conflict-diff-view");
    expect(conflictDiffHtml).toContain("pamu-code-view-surface");

    // Resolution A: Adopt Disk Version discards user draft and adopts Agent's disk revision.
    await store
      .getState()
      .resolveConflictWithDisk(ROOT_ALPHA.rootKey, "src/shared.ts");
    const adoptedTab = store
      .getState()
      .byRoot[ROOT_ALPHA.rootKey]?.tabs.find(
        (t) => t.relativePath === "src/shared.ts",
      );
    expect(adoptedTab?.dirty).toBe(false);
    expect(adoptedTab?.conflict).toBeNull();
    expect(adoptedTab?.baseContent).toBe(
      "export const owner = 'agent';\nexport const n = 1;\n",
    );

    // Resolution B: User edits again, Agent writes a third version, CAS save returns conflict, then Force Overwrite succeeds.
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "src/shared.ts",
        "export const owner = 'user-final';\nexport const n = 3;\n",
      );
    harness.setWorkspaceFiles(WORKSPACE_ALPHA.id, {
      "nested/clean.ts": makeTextPreview(
        "nested/clean.ts",
        "export const c = 2;\n",
      ),
      "src/shared.ts": makeTextPreview(
        "src/shared.ts",
        "export const owner = 'agent-v3';\nexport const n = 3;\n",
      ),
    });

    const casConflict = await store
      .getState()
      .saveTab(ROOT_ALPHA.rootKey, "src/shared.ts");
    expect(casConflict.kind).toBe("conflict");

    const forced = await store
      .getState()
      .overwriteConflictWithDraft(ROOT_ALPHA.rootKey, "src/shared.ts");
    expect(forced.kind).toBe("saved");
    const finalDisk = await readWorkspaceFilePreview({
      workspaceId: WORKSPACE_ALPHA.id,
      relativePath: "src/shared.ts",
    });
    expect(finalDisk.kind === "text" ? finalDisk.content : "").toBe(
      "export const owner = 'user-final';\nexport const n = 3;\n",
    );

    controller.dispose();
  });

  test("recovers from external delete/rename (recreate vs discard) and directory replacement", async () => {
    const harness = createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/ephemeral.ts": makeTextPreview(
          "src/ephemeral.ts",
          "export const keep = 1;\n",
        ),
      },
    });

    const store = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });
    await store.getState().openFileTab({
      workspaceId: WORKSPACE_ALPHA.id,
      workspaceName: WORKSPACE_ALPHA.name,
      workspacePath: WORKSPACE_ALPHA.path,
      relativePath: "src/ephemeral.ts",
    });
    store.getState().enterEditMode(ROOT_ALPHA.rootKey, "src/ephemeral.ts");
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "src/ephemeral.ts",
        "export const keep = 42;\n",
      );

    // External delete/rename removes file from disk.
    harness.setWorkspaceFiles(WORKSPACE_ALPHA.id, {});
    await store
      .getState()
      .recheckExecutionRootTabsFromDisk(ROOT_ALPHA.rootKey, [
        "src/ephemeral.ts",
      ]);

    const deletedTab = store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(deletedTab?.dirty).toBe(true);
    expect(deletedTab?.draftContent).toBe("export const keep = 42;\n");
    expect(deletedTab?.missingOnDisk?.reason).toBe("deleted");

    // Recovery A: Recreate at original path restores the file on disk.
    const recreated = await store
      .getState()
      .recreateMissingFileFromDraft(ROOT_ALPHA.rootKey, "src/ephemeral.ts");
    expect(recreated.kind).toBe("saved");
    const diskAfterRecreate = await readWorkspaceFilePreview({
      workspaceId: WORKSPACE_ALPHA.id,
      relativePath: "src/ephemeral.ts",
    });
    expect(
      diskAfterRecreate.kind === "text" ? diskAfterRecreate.content : "",
    ).toBe("export const keep = 42;\n");

    // Recovery B: Edit again, delete externally, then Discard returns clean read-only missing state.
    store
      .getState()
      .updateDraftContent(
        ROOT_ALPHA.rootKey,
        "src/ephemeral.ts",
        "export const keep = 99;\n",
      );
    harness.setWorkspaceFiles(WORKSPACE_ALPHA.id, {});
    await store
      .getState()
      .recheckExecutionRootTabsFromDisk(ROOT_ALPHA.rootKey, [
        "src/ephemeral.ts",
      ]);
    store.getState().discardTabChanges(ROOT_ALPHA.rootKey, "src/ephemeral.ts");
    const discardedTab = store.getState().byRoot[ROOT_ALPHA.rootKey]?.tabs[0];
    expect(discardedTab?.dirty).toBe(false);
    expect(discardedTab?.mode).toBe("preview");
    expect(discardedTab?.draftContent).toBeNull();
    expect(discardedTab?.missingOnDisk?.reason).toBe("deleted");
  });

  test("preserves buffers on same-workspace thread switch and guards dirty tab close, workspace switch, safe exit, and auto-update restart with conflict-abort jump", async () => {
    const harness = createEditorAcceptanceHarness({
      [WORKSPACE_ALPHA.id]: {
        "src/a.ts": makeTextPreview("src/a.ts", "export const a = 1;\n"),
        "src/conflict.ts": makeTextPreview(
          "src/conflict.ts",
          "export const c = 1;\n",
        ),
      },
      [WORKSPACE_BETA.id]: {
        "notes.md": makeTextPreview("notes.md", "# Beta\n"),
      },
    });

    const editorStore = createWorkspaceFileEditorStore({
      readWorkspaceFilePreview,
      writeWorkspaceFile,
    });
    const guardStore = createUnsavedGuardStore({
      editorStore,
      syncUnsavedFn: syncUnsavedBuffers,
    });
    const hostSync = createUnsavedBuffersHostSync({
      editorStore,
      syncFn: syncUnsavedBuffers,
    });

    const unlistenExit = await subscribeExitPrompt((summary) => {
      useLifecycleStore.getState().openExitPrompt(summary);
    });

    try {
      // Open & dirty two tabs in Alpha.
      for (const [path, draft] of [
        ["src/a.ts", "export const a = 2;\n"],
        ["src/conflict.ts", "export const c = 2;\n"],
      ] as const) {
        await editorStore.getState().openFileTab({
          workspaceId: WORKSPACE_ALPHA.id,
          workspaceName: WORKSPACE_ALPHA.name,
          workspacePath: WORKSPACE_ALPHA.path,
          relativePath: path,
        });
        editorStore.getState().enterEditMode(ROOT_ALPHA.rootKey, path);
        editorStore
          .getState()
          .updateDraftContent(ROOT_ALPHA.rootKey, path, draft);
      }
      await hostSync.flushNow();
      expect(harness.getUnsavedBuffers().map((f) => f.relativePath)).toEqual([
        "src/a.ts",
        "src/conflict.ts",
      ]);

      // 1. Same-workspace thread switch & side-pane collapse NEVER interrupt and preserve all buffers.
      useNavigationStore
        .getState()
        .selectThread("thread-1", WORKSPACE_ALPHA.id);
      useLayoutStore.getState().setSidePaneOpen(true);
      let switchedSameWs = false;
      expect(
        guardStore.getState().requestWorkspaceSwitch({
          fromWorkspaceId: WORKSPACE_ALPHA.id,
          toWorkspaceId: WORKSPACE_ALPHA.id,
          onProceed: () => {
            useNavigationStore
              .getState()
              .selectThread("thread-2", WORKSPACE_ALPHA.id);
            switchedSameWs = true;
          },
        }),
      ).toBe(true);
      useLayoutStore.getState().setSidePaneOpen(false);
      expect(switchedSameWs).toBe(true);
      expect(guardStore.getState().prompt).toBeNull();
      expect(useNavigationStore.getState().activeThreadId).toBe("thread-2");
      expect(
        editorStore.getState().getDirtyPathsForRoot(ROOT_ALPHA.rootKey),
      ).toEqual(["src/a.ts", "src/conflict.ts"]);

      // 2. Closing a dirty tab intercepts cleanly (Cancel keeps tab dirty).
      expect(
        guardStore.getState().requestCloseTab(ROOT_ALPHA.rootKey, "src/a.ts"),
      ).toBe(false);
      expect(guardStore.getState().prompt?.kind).toBe("close_tab");
      guardStore.getState().cancel();
      expect(guardStore.getState().prompt).toBeNull();

      // 3. Cross-workspace switch intercepts; simulate external conflict on src/conflict.ts -> Save-all aborts and jumps to src/conflict.ts!
      harness.setWorkspaceFiles(WORKSPACE_ALPHA.id, {
        "src/a.ts": makeTextPreview("src/a.ts", "export const a = 1;\n"),
        "src/conflict.ts": makeTextPreview(
          "src/conflict.ts",
          "export const c = 999; // external agent\n",
        ),
      });
      editorStore.getState().selectTab(ROOT_ALPHA.rootKey, "src/a.ts");
      let switchedCrossWs = false;
      expect(
        guardStore.getState().requestWorkspaceSwitch({
          fromWorkspaceId: WORKSPACE_ALPHA.id,
          toWorkspaceId: WORKSPACE_BETA.id,
          onProceed: () => {
            switchedCrossWs = true;
          },
        }),
      ).toBe(false);
      const switchAbort = await guardStore.getState().saveAndContinue();
      expect(switchAbort.status).toBe("aborted");
      if (switchAbort.status === "aborted") {
        expect(switchAbort.failedTab).toMatchObject({
          workspaceId: WORKSPACE_ALPHA.id,
          worktreePath: null,
          rootKey: ROOT_ALPHA.rootKey,
          relativePath: "src/conflict.ts",
        });
        expect(switchAbort.outcome.kind).toBe("conflict");
      }
      expect(switchedCrossWs).toBe(false);
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
      expect(useLayoutStore.getState().sidePaneTab).toBe("files");
      expect(
        editorStore.getState().byRoot[ROOT_ALPHA.rootKey]?.activeTabPath,
      ).toBe("src/conflict.ts");

      // 4. Safe exit with ZERO active turns + unsaved src/conflict.ts intercepts; Save all & quit aborts on conflict & jumps to offending tab.
      useNavigationStore.setState({ activeWorkspaceId: WORKSPACE_BETA.id });
      useLayoutStore.setState({
        sidePaneOpen: false,
        sidePaneTab: "changes",
      });
      await hostSync.flushNow();
      await requestAppExit();
      expect(useLifecycleStore.getState().exitPrompt?.activeTurns).toEqual([]);
      expect(
        useLifecycleStore
          .getState()
          .exitPrompt?.unsavedFiles.map((f) => f.relativePath),
      ).toEqual(["src/conflict.ts"]);

      let exitConfirmed = 0;
      const exitAbort = await useLifecycleStore.getState().saveAllAndExit({
        editorStore,
        confirmHostExitFn: async () => {
          exitConfirmed += 1;
        },
      });
      expect(exitAbort.ok).toBe(false);
      if (!exitAbort.ok && exitAbort.aborted) {
        expect(exitAbort.failedTab).toMatchObject({
          workspaceId: WORKSPACE_ALPHA.id,
          worktreePath: null,
          rootKey: ROOT_ALPHA.rootKey,
          relativePath: "src/conflict.ts",
        });
        expect(exitAbort.outcome.kind).toBe("conflict");
      }
      expect(exitConfirmed).toBe(0);
      expect(useLifecycleStore.getState().exitSettling).toBe(false);
      expect(useNavigationStore.getState().activeWorkspaceId).toBe(
        WORKSPACE_ALPHA.id,
      );
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
      expect(useLayoutStore.getState().sidePaneTab).toBe("files");
      expect(
        editorStore.getState().byRoot[ROOT_ALPHA.rootKey]?.activeTabPath,
      ).toBe("src/conflict.ts");

      // 5. Auto-update restart with ZERO active turns + unsaved src/conflict.ts intercepts;
      //    Save all & restart aborts on conflict & jumps to offending tab; Discard & restart proceeds.
      const downloadedState = makeDownloadedUpdateState();
      useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });
      let confirmedInstalls = 0;
      harness.setInstallUpdateAndRestart(async (options) => {
        if (options?.confirmed) {
          confirmedInstalls += 1;
          return {
            kind: "started",
            state: { ...downloadedState, status: "installing" },
          };
        }
        const unsaved = editorStore.getState().getUnsavedFileSummaries();
        return {
          kind: "needs_confirmation",
          activeTurns: 0,
          pendingApprovals: 0,
          unsavedFiles: unsaved.length,
          summary: {
            shuttingDown: false,
            activeTurns: [],
            pendingInteractions: [],
            unsavedFiles: unsaved,
            activeGitDeliveries: [],
            activeCompactions: [],
          },
        };
      });

      const updateGate = await useUpdaterStore
        .getState()
        .installUpdateAndRestart(false, { editorStore });
      expect(updateGate.kind).toBe("needs_confirmation");
      if (updateGate.kind === "needs_confirmation") {
        expect(updateGate.activeTurns).toBe(0);
        expect(updateGate.unsavedFiles).toBe(1);
      }

      useLayoutStore.setState({ sidePaneOpen: false, sidePaneTab: "changes" });
      const updateAbort = await useUpdaterStore
        .getState()
        .saveAllAndInstallUpdate({ editorStore });
      expect(updateAbort.kind).toBe("aborted");
      if (updateAbort.kind === "aborted") {
        expect(updateAbort.failedTab).toMatchObject({
          workspaceId: WORKSPACE_ALPHA.id,
          worktreePath: null,
          rootKey: ROOT_ALPHA.rootKey,
          relativePath: "src/conflict.ts",
        });
        expect(updateAbort.outcome.kind).toBe("conflict");
      }
      expect(confirmedInstalls).toBe(0);
      expect(useUpdaterStore.getState().dialogOpen).toBe(false);
      expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
      expect(useLayoutStore.getState().sidePaneTab).toBe("files");

      // Discard & restart clears dirty buffers and completes confirmed update install.
      useUpdaterStore.setState({ state: downloadedState, dialogOpen: true });
      const updateDiscard = await useUpdaterStore
        .getState()
        .discardUnsavedAndInstallUpdate({ editorStore });
      expect(updateDiscard.kind).toBe("started");
      expect(confirmedInstalls).toBe(1);
      expect(editorStore.getState().getUnsavedFileSummaries()).toEqual([]);
    } finally {
      unlistenExit();
      hostSync.dispose();
    }
  });
});
