/**
 * Acceptance and regression tests for draft-safe historical Edit & Resend:
 * overwrite protection across text, references, and staged attachments, structured
 * `Turn.references` loading and background re-validation, non-blocking toast for
 * historical `Turn.attachments`, and hover trigger rendering in `TurnMessageRows`.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  TurnAttachmentMeta,
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { createToastCapture } from "#test/support/toastCapture";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import type { ComposerAttachmentItem } from "@/features/threads/composer-attachments/attachmentModel";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import {
  applyEditAndResendToComposer,
  type EditAndResendSource,
  hasUnsentComposerDraft,
  requestEditAndResend,
} from "@/features/threads/submission/editAndResend";
import { UserMessageRow } from "@/features/threads/turn/TurnMessageRows";
import { useDraftStore } from "@/state";

const THREAD_ID = "thread-edit-resend";
const WORKSPACE_ID = "ws-edit-resend";

// Creates a minimal mock `ComposerEditorHandle` recording loaded drafts, focus calls, and reference validations.
function createMockEditorHandle(initial?: {
  text?: string;
  references?: WorkspaceReference[];
}) {
  let currentText = initial?.text ?? "";
  let currentRefs: WorkspaceReference[] = [...(initial?.references ?? [])];
  const loadCalls: Array<{
    text: string;
    references: WorkspaceReference[];
  }> = [];
  const validationCalls: WorkspaceReferenceValidation[][] = [];
  let focusCount = 0;

  const handle: ComposerEditorHandle = {
    focus: () => {
      focusCount += 1;
    },
    clear: () => {
      currentText = "";
      currentRefs = [];
    },
    setText: (text: string) => {
      currentText = text;
    },
    insertMentionTrigger: () => {
      currentText += "@";
    },
    insertSlashTrigger: () => {
      currentText += "/";
    },
    insertText: (text: string) => {
      currentText += text;
    },
    insertWorkspaceReference: (ref: WorkspaceReference) => {
      currentRefs = [...currentRefs, ref];
    },
    loadDraft: (params) => {
      currentText = params.text;
      currentRefs = [...(params.references ?? [])];
      loadCalls.push({ text: currentText, references: [...currentRefs] });
      return {
        text: currentText,
        editorStateJson: JSON.stringify({ text: currentText }),
        references: [...currentRefs],
        hasInvalidReferences: false,
      };
    },
    getSnapshot: () => ({
      text: currentText,
      editorStateJson: JSON.stringify({ text: currentText }),
      references: [...currentRefs],
      hasInvalidReferences: false,
    }),
    applyReferenceValidations: (validations) => {
      validationCalls.push([...validations]);
      return validations.filter((item) => !item.valid).length;
    },
  };

  return {
    handle,
    loadCalls,
    validationCalls,
    getFocusCount: () => focusCount,
  };
}

// Creates a staged attachment item fixture for composer attachment store checks.
function makeStagedAttachment(id: string): ComposerAttachmentItem {
  return {
    id,
    stagedId: `att-${id}`,
    fileName: "notes.png",
    mimeType: "image/png",
    sizeBytes: 1024,
    source: "picker",
    status: "ready",
    error: null,
    thumbnailDataUrl: null,
    retryInput: {
      kind: "localFile",
      path: "D:/Work/notes.png",
      source: "picker",
    },
    order: 0,
  };
}

const SAMPLE_REFERENCE: WorkspaceReference = {
  relativePath: "src/app.ts",
  label: "app.ts",
  kind: "file",
};

const SAMPLE_ATTACHMENT: TurnAttachmentMeta = {
  id: "att-hist-1",
  fileName: "diagram.png",
  mimeType: "image/png",
  sizeBytes: 4096,
  source: "picker",
  delivery: "inline_image",
  claimedPath: null,
  thumbnailDataUrl: null,
};

describe("Edit & resend draft safety, references, and attachments", () => {
  afterEach(() => {
    resetTestTransports();
    useDraftStore.setState({
      threadDrafts: {},
      threadRichDrafts: {},
      threadSendErrors: {},
    });
    useComposerAttachmentStore.setState({ scopes: {} });
  });

  test("applies immediately when composer is empty, loads references, and re-validates via Rust", async () => {
    const validatedCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      references: WorkspaceReference[];
    }> = [];
    const expectedValidation: WorkspaceReferenceValidation = {
      relativePath: "src/app.ts",
      valid: false,
      kind: "file",
      issue: "missing",
    };

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async (params) => {
          validatedCalls.push(params);
          return [expectedValidation];
        },
      },
    });

    const editor = createMockEditorHandle();
    const source: EditAndResendSource = {
      prompt: "Refactor @app.ts",
      references: [SAMPLE_REFERENCE],
      attachments: [],
    };

    expect(hasUnsentComposerDraft(THREAD_ID, editor.handle)).toBe(false);
    const outcome = requestEditAndResend({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source,
      editorHandle: editor.handle,
      attachmentsNoticeMessage: "Re-attach manually",
    });
    expect(outcome).toBe("applied");

    await Promise.resolve();
    await Promise.resolve();

    expect(editor.loadCalls).toEqual([
      { text: "Refactor @app.ts", references: [SAMPLE_REFERENCE] },
    ]);
    expect(editor.getFocusCount()).toBe(1);
    expect(useDraftStore.getState().threadDrafts[THREAD_ID]).toBe(
      "Refactor @app.ts",
    );
    expect(
      useDraftStore.getState().threadRichDrafts[THREAD_ID]?.references,
    ).toEqual([SAMPLE_REFERENCE]);
    expect(validatedCalls).toEqual([
      {
        workspaceId: WORKSPACE_ID,
        worktreePath: null,
        references: [SAMPLE_REFERENCE],
      },
    ]);
    expect(editor.validationCalls).toEqual([[expectedValidation]]);
  });

  test("requires overwrite confirmation when draft text, references, or staged attachments exist", () => {
    const editorWithText = createMockEditorHandle({ text: "Unsent draft" });
    const source: EditAndResendSource = {
      prompt: "Old turn prompt",
      references: [],
      attachments: [],
    };

    expect(hasUnsentComposerDraft(THREAD_ID, editorWithText.handle)).toBe(true);
    const textOutcome = requestEditAndResend({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source,
      editorHandle: editorWithText.handle,
      attachmentsNoticeMessage: "Re-attach manually",
    });
    expect(textOutcome).toBe("confirm_required");
    expect(editorWithText.loadCalls).toHaveLength(0);
    expect(editorWithText.handle.getSnapshot().text).toBe("Unsent draft");

    const emptyEditor = createMockEditorHandle();
    useComposerAttachmentStore.setState({
      scopes: { [THREAD_ID]: [makeStagedAttachment("staged-1")] },
    });
    expect(hasUnsentComposerDraft(THREAD_ID, emptyEditor.handle)).toBe(true);
    const attachmentOutcome = requestEditAndResend({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source,
      editorHandle: emptyEditor.handle,
      attachmentsNoticeMessage: "Re-attach manually",
    });
    expect(attachmentOutcome).toBe("confirm_required");
    expect(
      useComposerAttachmentStore.getState().scopes[THREAD_ID],
    ).toHaveLength(1);
  });

  test("clears staged attachments and emits info toast for historical attachments upon confirm", async () => {
    const toastCapture = createToastCapture();
    const cancelledAttachmentIds: string[] = [];
    installTestTransports({
      agent: {
        cancelStagedAttachment: async (id) => {
          cancelledAttachmentIds.push(id);
        },
      },
    });

    try {
      const editor = createMockEditorHandle({ text: "In-progress draft" });
      useComposerAttachmentStore.setState({
        scopes: { [THREAD_ID]: [makeStagedAttachment("staged-2")] },
      });

      await applyEditAndResendToComposer({
        threadId: THREAD_ID,
        workspaceId: WORKSPACE_ID,
        worktreePath: null,
        source: {
          prompt: "Explain screenshot",
          references: [],
          attachments: [SAMPLE_ATTACHMENT],
        },
        editorHandle: editor.handle,
        attachmentsNoticeMessage: "Original attachments were not reattached",
      });

      expect(
        useComposerAttachmentStore.getState().scopes[THREAD_ID] ?? [],
      ).toHaveLength(0);
      expect(cancelledAttachmentIds).toEqual(["att-staged-2"]);
      expect(editor.handle.getSnapshot().text).toBe("Explain screenshot");
      expect(toastCapture.latestNotice()).toBe(
        "Original attachments were not reattached",
      );
    } finally {
      toastCapture.dispose();
    }
  });

  test("UserMessageRow renders edit-and-resend hover trigger for prompt or references", () => {
    const html = renderToStaticMarkup(
      <UserMessageRow
        text=""
        references={[SAMPLE_REFERENCE]}
        attachments={[SAMPLE_ATTACHMENT]}
        matches={[]}
        activeMatchIndex={-1}
        onEditAndResend={() => {}}
      />,
    );
    expect(html).toContain('data-testid="edit-resend-user-turn-button"');
  });
});
