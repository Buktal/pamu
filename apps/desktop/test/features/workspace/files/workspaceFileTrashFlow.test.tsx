/**
 * Behavior and markup tests for workspace file trash confirmation and the explicit
 * permanent-delete fallback triggered exclusively on `trash_unavailable`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { decodeHtml } from "#test/support/html";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  ConfirmDialogBody,
  type ConfirmDialogProps,
} from "@/components/ConfirmDialog";
import { createWorkspaceFilePreviewStore } from "@/features/workspace/file-preview/filePreviewStore";
import { executeWorkspaceEntryDeleteAction } from "@/features/workspace/file-tree/useWorkspaceFileTreeCrud";
import {
  WorkspaceFileTrashDialog,
  type WorkspaceFileTrashDialogProps,
} from "@/features/workspace/file-tree/WorkspaceFileTrashDialog";
import i18n, { extractErrorMessage } from "@/i18n";
import { createExecutionRootTarget } from "@/lib/executionRoot";

afterEach(async () => {
  resetTestTransports();
  await i18n.changeLanguage("en-US");
});

const SAMPLE_ENTRY: WorkspaceDirectoryEntry = {
  relativePath: "src/app.ts",
  name: "app.ts",
  kind: "file",
  sizeBytes: 64,
  hidden: false,
  ignored: false,
  isSymlink: false,
};

function makeRoot() {
  return createExecutionRootTarget({
    workspaceId: "ws-wsl",
    workspacePath: "\\\\wsl.localhost\\Ubuntu\\home\\dev\\repo",
    worktreePath: null,
  });
}

function makeFakeTree() {
  const refreshed: Array<{ dirs: string[]; silent: boolean }> = [];
  const selected: Array<string | null> = [];
  return {
    refreshed,
    selected,
    tree: {
      refreshDirectories: async (dirs: readonly string[], silent: boolean) => {
        refreshed.push({ dirs: [...dirs], silent });
      },
      selectPath: (path: string | null) => {
        selected.push(path);
      },
    },
  };
}

function TrashDialogProbe({
  dialogProps,
  onCapture,
}: {
  dialogProps: WorkspaceFileTrashDialogProps;
  onCapture: (props: ConfirmDialogProps) => void;
}) {
  const confirmEl = WorkspaceFileTrashDialog(dialogProps);
  const confirmProps = confirmEl.props as ConfirmDialogProps;
  onCapture(confirmProps);
  return createElement(
    ConfirmDialogBody,
    {
      withinAlertDialog: false,
      tone: confirmProps.tone,
      busy: confirmProps.busy,
      icon: confirmProps.icon,
      title: confirmProps.title,
      description: confirmProps.description,
      footer: confirmProps.footer,
    },
    confirmProps.children,
  );
}

// Renders `WorkspaceFileTrashDialog`'s real ConfirmDialog props inline for static SSR verification.
function renderTrashDialog(props: WorkspaceFileTrashDialogProps): {
  markup: string;
  confirmProps: ConfirmDialogProps;
} {
  let capturedProps: ConfirmDialogProps | null = null;
  const markup = decodeHtml(
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(TrashDialogProbe, {
          dialogProps: props,
          onCapture: (confirmProps) => {
            capturedProps = confirmProps;
          },
        }),
      ),
    ),
  );
  if (!capturedProps) {
    throw new Error(
      "Expected ConfirmDialog props from WorkspaceFileTrashDialog",
    );
  }
  return { markup, confirmProps: capturedProps };
}

describe("workspace file trash & trash_unavailable permanent-delete flow", () => {
  test("moves entry to OS trash normally without invoking permanent delete", async () => {
    const executionRoot = makeRoot();
    const previewStore = createWorkspaceFilePreviewStore();
    const { refreshed, selected, tree } = makeFakeTree();
    const trashCalls: string[] = [];
    let permanentCalls = 0;

    installTestTransports({
      agent: {
        trashWorkspaceEntry: async ({ relativePath }) => {
          trashCalls.push(relativePath);
          return {
            relativePath,
            parentDir: "src",
            kind: "file",
          };
        },
        deleteWorkspaceEntryPermanently: async () => {
          permanentCalls += 1;
          return {
            relativePath: "src/app.ts",
            parentDir: "src",
            kind: "file",
          };
        },
      },
    });

    const outcome = await executeWorkspaceEntryDeleteAction({
      executionRoot,
      target: SAMPLE_ENTRY,
      mode: "trash",
      nextFocusPath: "src/index.ts",
      tree,
      previewStore,
    });

    expect(outcome).toEqual({ kind: "deleted", mode: "trash" });
    expect(trashCalls).toEqual(["src/app.ts"]);
    expect(permanentCalls).toBe(0);
    expect(refreshed).toEqual([{ dirs: ["src"], silent: true }]);
    expect(selected).toEqual(["src/index.ts"]);
  });

  test("escalates to explicit permanent-delete confirmation strictly on trash_unavailable", async () => {
    const executionRoot = makeRoot();
    const previewStore = createWorkspaceFilePreviewStore();
    const { refreshed, selected, tree } = makeFakeTree();
    const permanentCalls: string[] = [];

    installTestTransports({
      agent: {
        trashWorkspaceEntry: async () => {
          throw createCommandFailure("trash_unavailable");
        },
        deleteWorkspaceEntryPermanently: async ({ relativePath }) => {
          permanentCalls.push(relativePath);
          return {
            relativePath,
            parentDir: "src",
            kind: "file",
          };
        },
      },
    });

    // Step 1: initial trash attempt must NOT permanently delete or refresh; it must request confirmation.
    const firstOutcome = await executeWorkspaceEntryDeleteAction({
      executionRoot,
      target: SAMPLE_ENTRY,
      mode: "trash",
      nextFocusPath: "src/index.ts",
      tree,
      previewStore,
    });
    expect(firstOutcome).toEqual({ kind: "require_permanent_confirmation" });
    expect(permanentCalls).toEqual([]);
    expect(refreshed).toEqual([]);
    expect(selected).toEqual([]);

    // Step 2: once the user confirms permanent deletion, invoke permanent delete and refresh tree.
    const confirmedOutcome = await executeWorkspaceEntryDeleteAction({
      executionRoot,
      target: SAMPLE_ENTRY,
      mode: "permanent",
      nextFocusPath: "src/index.ts",
      tree,
      previewStore,
    });
    expect(confirmedOutcome).toEqual({ kind: "deleted", mode: "permanent" });
    expect(permanentCalls).toEqual(["src/app.ts"]);
    expect(refreshed).toEqual([{ dirs: ["src"], silent: true }]);
    expect(selected).toEqual(["src/index.ts"]);
  });

  test("does not offer permanent deletion for unrelated trash failures", async () => {
    const executionRoot = makeRoot();
    const previewStore = createWorkspaceFilePreviewStore();
    const { refreshed, tree } = makeFakeTree();

    installTestTransports({
      agent: {
        trashWorkspaceEntry: async () => {
          throw createCommandFailure("workspace_entry_unwritable");
        },
      },
    });

    const outcome = await executeWorkspaceEntryDeleteAction({
      executionRoot,
      target: SAMPLE_ENTRY,
      mode: "trash",
      nextFocusPath: null,
      tree,
      previewStore,
    });
    expect(outcome.kind).toBe("error");
    expect(refreshed).toEqual([]);
  });

  test("renders normal trash confirmation by default and explicit permanent-delete copy on escalation", async () => {
    await i18n.changeLanguage("en-US");
    expect(
      extractErrorMessage(createCommandFailure("trash_unavailable")),
    ).toContain("System trash is unavailable");

    const { markup: trashMarkup, confirmProps: trashConfirm } =
      renderTrashDialog({
        target: SAMPLE_ENTRY,
        mode: "trash",
        dirtyTabCount: 0,
        busy: false,
        onConfirm: async () => {},
        onCancel: () => {},
      });
    expect(trashConfirm.open).toBe(true);
    expect(trashConfirm.contentTestId).toBe("workspace-file-trash-dialog");
    expect(trashMarkup).toContain("Move to Trash?");
    expect(trashMarkup).toContain('data-testid="workspace-file-trash-confirm"');

    const { markup: permanentMarkup, confirmProps: permanentConfirm } =
      renderTrashDialog({
        target: SAMPLE_ENTRY,
        mode: "permanent",
        dirtyTabCount: 2,
        busy: true,
        onConfirm: async () => {},
        onCancel: () => {},
      });
    expect(permanentConfirm.locked).toBe(true);
    expect(permanentMarkup).toContain("delete permanently");
    expect(permanentMarkup).toContain("cannot be undone");
    expect(permanentMarkup).toContain("2 unsaved open tab");
    expect(permanentMarkup).toContain(
      'data-testid="workspace-file-permanent-delete-confirm"',
    );

    await i18n.changeLanguage("zh-CN");
    expect(
      extractErrorMessage(createCommandFailure("trash_unavailable")),
    ).toContain("回收站");
    const { markup: zhPermanentMarkup } = renderTrashDialog({
      target: SAMPLE_ENTRY,
      mode: "permanent",
      dirtyTabCount: 1,
      busy: false,
      onConfirm: async () => {},
      onCancel: () => {},
    });
    expect(zhPermanentMarkup).toContain("永久删除");
    expect(zhPermanentMarkup).toContain("无法恢复");
  });
});
