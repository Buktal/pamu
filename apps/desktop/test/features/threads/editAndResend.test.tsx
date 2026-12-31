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
  invalidateEditAndResendValidation,
  requestEditAndResend,
} from "@/features/threads/submission/editAndResend";
import {
  followupEditAttachmentScope,
  useFollowupQueueStore,
} from "@/features/threads/submission/followupQueueStore";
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
    insertSkillTrigger: () => {
      currentText += "$";
    },
    insertSkillMention: (skill) => {
      currentText += `$${skill.name} `;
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
        skills: [...(params.skills ?? [])],
        hasInvalidReferences: false,
      };
    },
    getSnapshot: () => ({
      text: currentText,
      editorStateJson: JSON.stringify({ text: currentText }),
      references: [...currentRefs],
      skills: [],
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
    useFollowupQueueStore.getState().reset();
    invalidateEditAndResendValidation(THREAD_ID);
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

  test("UserMessageRow renders edit-and-resend hover trigger for prompt, references, or attachment-only turns", () => {
    const refHtml = renderToStaticMarkup(
      <UserMessageRow
        text=""
        references={[SAMPLE_REFERENCE]}
        attachments={[SAMPLE_ATTACHMENT]}
        matches={[]}
        activeMatchIndex={-1}
        onEditAndResend={() => {}}
      />,
    );
    expect(refHtml).toContain('data-testid="edit-resend-user-turn-button"');

    const attOnlyHtml = renderToStaticMarkup(
      <UserMessageRow
        text=""
        references={[]}
        attachments={[SAMPLE_ATTACHMENT]}
        matches={[]}
        activeMatchIndex={-1}
        onEditAndResend={() => {}}
      />,
    );
    expect(attOnlyHtml).toContain('data-testid="edit-resend-user-turn-button"');
    expect(attOnlyHtml).not.toContain(
      'data-testid="copy-user-markdown-button"',
    );
  });

  test("protects active queued follow-up edits even when empty and tears down edit scope on confirm", async () => {
    const cancelledIds: string[] = [];
    const editingFlags: boolean[] = [];
    installTestTransports({
      agent: {
        cancelStagedAttachment: async (id) => {
          cancelledIds.push(id);
        },
        setThreadFollowupEditing: async ({ editing }) => {
          editingFlags.push(editing);
          return {
            seq: 0,
            items: [],
            pauseReason: null,
            pendingImmediateItemId: null,
          };
        },
      },
    });

    const queue = useFollowupQueueStore.getState();
    useDraftStore.getState().setThreadDraft(THREAD_ID, "Parked real draft");
    queue.startEditing(THREAD_ID, {
      id: "fq-1",
      prompt: "Queued followup",
      richPromptJson: null,
      references: [],
      skills: [],
      attachments: [],
      createdAt: 1,
      updatedAt: 1,
    });
    queue.updateEditingDraft(THREAD_ID, "", null);
    const editScope = followupEditAttachmentScope(THREAD_ID);
    useComposerAttachmentStore.setState({
      scopes: { [editScope]: [makeStagedAttachment("edit-att-1")] },
    });

    const emptyEditor = createMockEditorHandle({ text: "" });
    expect(hasUnsentComposerDraft(THREAD_ID, emptyEditor.handle)).toBe(true);
    expect(
      requestEditAndResend({
        threadId: THREAD_ID,
        workspaceId: WORKSPACE_ID,
        worktreePath: null,
        source: {
          prompt: "Historical prompt",
          references: [],
          attachments: [],
        },
        editorHandle: emptyEditor.handle,
        attachmentsNoticeMessage: "Re-attach manually",
      }),
    ).toBe("confirm_required");

    await applyEditAndResendToComposer({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source: {
        prompt: "Historical prompt",
        references: [],
        attachments: [],
      },
      editorHandle: emptyEditor.handle,
      attachmentsNoticeMessage: "Re-attach manually",
    });

    expect(
      useFollowupQueueStore.getState().editingByThread[THREAD_ID],
    ).toBeUndefined();
    expect(editingFlags).toEqual([false]);
    expect(
      useComposerAttachmentStore.getState().scopes[editScope] ?? [],
    ).toHaveLength(0);
    expect(cancelledIds).toEqual(["att-edit-att-1"]);
    expect(emptyEditor.handle.getSnapshot().text).toBe("Historical prompt");
    expect(useDraftStore.getState().threadDrafts[THREAD_ID]).toBe(
      "Historical prompt",
    );
  });

  test("ignores stale async reference validations after newer edits, text changes, or unmount", async () => {
    const resolvers: Array<
      (validations: WorkspaceReferenceValidation[]) => void
    > = [];
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async () =>
          new Promise<WorkspaceReferenceValidation[]>((resolve) => {
            resolvers.push(resolve);
          }),
      },
    });

    const editor = createMockEditorHandle();
    let active = true;

    const first = applyEditAndResendToComposer({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source: {
        prompt: "First @app.ts",
        references: [SAMPLE_REFERENCE],
        attachments: [],
      },
      editorHandle: editor.handle,
      attachmentsNoticeMessage: "Notice",
      isStillActive: () => active,
    });
    const second = applyEditAndResendToComposer({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source: {
        prompt: "Second @app.ts",
        references: [SAMPLE_REFERENCE],
        attachments: [],
      },
      editorHandle: editor.handle,
      attachmentsNoticeMessage: "Notice",
      isStillActive: () => active,
    });

    // Resolve first (stale) request: must be ignored.
    resolvers[0]?.([
      {
        relativePath: "src/app.ts",
        valid: false,
        kind: "file",
        issue: "missing",
      },
    ]);
    await first;
    expect(editor.validationCalls).toHaveLength(0);

    // Mutate composer text before second resolves: must also be ignored.
    editor.handle.setText("User kept typing");
    resolvers[1]?.([
      {
        relativePath: "src/app.ts",
        valid: true,
        kind: "file",
        issue: null,
      },
    ]);
    await second;
    expect(editor.validationCalls).toHaveLength(0);

    // Unmounted / inactive guard ignores resolution even when text matches.
    const third = applyEditAndResendToComposer({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source: {
        prompt: "Third @app.ts",
        references: [SAMPLE_REFERENCE],
        attachments: [],
      },
      editorHandle: editor.handle,
      attachmentsNoticeMessage: "Notice",
      isStillActive: () => active,
    });
    active = false;
    resolvers[2]?.([
      {
        relativePath: "src/app.ts",
        valid: true,
        kind: "file",
        issue: null,
      },
    ]);
    await third;
    expect(editor.validationCalls).toHaveLength(0);
  });

  test("round8: aborts composer overwrite when thread becomes inactive during followup cancel await", async () => {
    let markStarted!: () => void;
    const editingStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let resolveEditing!: (value: {
      seq: number;
      items: [];
      pauseReason: null;
      pendingImmediateItemId: null;
    }) => void;
    installTestTransports({
      agent: {
        setThreadFollowupEditing: () => {
          markStarted();
          return new Promise((resolve) => {
            resolveEditing = resolve;
          });
        },
      },
    });
    useDraftStore.getState().setThreadDraft(THREAD_ID, "Keep my draft");
    useFollowupQueueStore.getState().startEditing(THREAD_ID, {
      id: "fq-r8",
      prompt: "Queued item",
      richPromptJson: null,
      references: [],
      skills: [],
      attachments: [],
      createdAt: 1,
      updatedAt: 1,
    });
    const editor = createMockEditorHandle({ text: "Queued item" });
    let active = true;
    const pending = applyEditAndResendToComposer({
      threadId: THREAD_ID,
      workspaceId: WORKSPACE_ID,
      worktreePath: null,
      source: {
        prompt: "Stale historical prompt",
        references: [],
        attachments: [],
      },
      editorHandle: editor.handle,
      attachmentsNoticeMessage: "Notice",
      isStillActive: () => active,
    });
    await editingStarted;
    active = false;
    resolveEditing({
      seq: 0,
      items: [],
      pauseReason: null,
      pendingImmediateItemId: null,
    });
    await pending;
    expect(useDraftStore.getState().threadDrafts[THREAD_ID]).toBe(
      "Keep my draft",
    );
    expect(editor.handle.getSnapshot().text).toBe("Keep my draft");
  });
});
