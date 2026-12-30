/**
 * Shared inline thread rename state machine for sidebar rows and the TitleBar.
 * Manages draft state, validation toasts, CJK IME composition guards, active-thread-switch
 * cancellation, and failed-save focus recovery without emitting duplicate command error toasts.
 */

import { MAX_THREAD_TITLE_CHARS, type Thread } from "@pamu/contracts";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { validateThreadTitleInput } from "@/features/workspace/workspaceUtils";
import { createImeCompositionGuard, type ImeCompositionGuard } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";
import { appToast } from "@/state";

export interface UseInlineThreadRenameOptions {
  thread: Thread | null;
  onRename?: (thread: Thread, title: string) => Promise<boolean>;
  canRename?: boolean;
  onBeginRename?: () => void;
}

export interface InlineThreadRenameInputBindings {
  inputRef: React.RefObject<HTMLInputElement | null>;
  draftTitle: string;
  savingRename: boolean;
  hasError: boolean;
  onChangeTitle: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: () => void;
}

export interface UseInlineThreadRenameResult {
  editing: boolean;
  draftTitle: string;
  hasError: boolean;
  savingRename: boolean;
  inputRef: React.RefObject<HTMLInputElement | null>;
  beginRename: () => void;
  cancelRename: () => void;
  commitRename: (allowEmptyCancel: boolean) => Promise<void>;
  inputProps: InlineThreadRenameInputBindings;
}

type DraftCommitAction =
  | { kind: "cancel" }
  | { kind: "invalid"; reason: "empty" | "too-long" }
  | { kind: "save"; title: string };

// Classifies a rename draft into cancel, validation-error, or save actions.
function evaluateInlineRenameDraft(
  draftTitle: string,
  targetThread: Thread,
  allowEmptyCancel: boolean,
): DraftCommitAction {
  const validation = validateThreadTitleInput(draftTitle);
  if (!validation.ok) {
    if (allowEmptyCancel && validation.reason === "empty") {
      return { kind: "cancel" };
    }
    return { kind: "invalid", reason: validation.reason };
  }
  if (targetThread.isTitleLocked && validation.title === targetThread.title) {
    return { kind: "cancel" };
  }
  return { kind: "save", title: validation.title };
}

// Handles Enter/Escape inside an inline rename field while yielding to active or recent CJK IME composition.
function handleInlineRenameKeyDown(
  event: React.KeyboardEvent<HTMLInputElement>,
  imeGuard: ImeCompositionGuard,
  onCommit: () => void,
  onCancel: () => void,
): void {
  if (
    isImeComposing(event.nativeEvent) ||
    imeGuard.isComposingOrRecentlyEnded()
  ) {
    return;
  }
  if (event.key === "Enter") {
    if (event.repeat) return;
    event.preventDefault();
    onCommit();
  } else if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  }
}

// Focuses and selects the rename input when entering edit mode, or resets the IME guard on exit.
function useInlineRenameFocusEffect(
  editing: boolean,
  inputRef: React.RefObject<HTMLInputElement | null>,
  imeGuardRef: React.RefObject<ImeCompositionGuard>,
): void {
  useEffect(() => {
    if (!editing) {
      imeGuardRef.current.reset();
      return;
    }
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing, inputRef, imeGuardRef]);
}

// Manages inline thread renaming across shell surfaces with IME protection and thread-switch cancellation.
export function useInlineThreadRename({
  thread,
  onRename,
  canRename = true,
  onBeginRename,
}: UseInlineThreadRenameOptions): UseInlineThreadRenameResult {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [hasError, setHasError] = useState(false);
  const [savingRename, setSavingRename] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  // Prevents blur from re-submitting or fighting an explicit Enter/Escape resolution.
  const renameSettledRef = useRef(false);
  const editingThreadRef = useRef<Thread | null>(null);

  const renameAllowed = Boolean(canRename && thread && onRename);

  useInlineRenameFocusEffect(editing, inputRef, imeGuardRef);

  // Cancels inline editing whenever the active thread switches away from the edited thread.
  useEffect(() => {
    if (editing && thread?.id !== editingThreadRef.current?.id) {
      renameSettledRef.current = true;
      editingThreadRef.current = null;
      setEditing(false);
      setHasError(false);
    }
  }, [editing, thread?.id]);

  // Enters inline rename mode pre-populated with the persisted thread title.
  const beginRename = () => {
    if (!renameAllowed || !thread) return;
    renameSettledRef.current = false;
    editingThreadRef.current = thread;
    onBeginRename?.();
    setDraftTitle(thread.title ?? "");
    setHasError(false);
    setEditing(true);
  };

  // Cancels inline editing without mutating the thread title.
  const cancelRename = () => {
    renameSettledRef.current = true;
    editingThreadRef.current = null;
    setEditing(false);
    setHasError(false);
  };

  // Validates and persists the draft title, keeping focus on validation or save failure.
  const commitRename = async (allowEmptyCancel: boolean) => {
    const targetThread = editingThreadRef.current;
    if (
      !thread ||
      !onRename ||
      !targetThread ||
      savingRename ||
      renameSettledRef.current
    ) {
      return;
    }
    if (thread.id !== targetThread.id) {
      cancelRename();
      return;
    }
    const action = evaluateInlineRenameDraft(
      draftTitle,
      targetThread,
      allowEmptyCancel,
    );
    if (action.kind === "cancel") {
      cancelRename();
      return;
    }
    if (action.kind === "invalid") {
      setHasError(true);
      appToast.error(
        action.reason === "empty"
          ? t("sidebar.renameEmptyError")
          : t("sidebar.renameTooLongError", { max: MAX_THREAD_TITLE_CHARS }),
      );
      inputRef.current?.focus();
      return;
    }
    renameSettledRef.current = true;
    setSavingRename(true);
    setHasError(false);
    const saved = await onRename(targetThread, action.title);
    setSavingRename(false);
    if (editingThreadRef.current?.id !== targetThread.id) return;
    if (saved) {
      editingThreadRef.current = null;
      setEditing(false);
    } else {
      renameSettledRef.current = false;
      setHasError(true);
      inputRef.current?.focus();
    }
  };

  return {
    editing,
    draftTitle,
    hasError,
    savingRename,
    inputRef,
    beginRename,
    cancelRename,
    commitRename,
    inputProps: {
      inputRef,
      draftTitle,
      savingRename,
      hasError,
      onChangeTitle: (value) => {
        setDraftTitle(value);
        if (hasError) setHasError(false);
      },
      onCompositionStart: () => imeGuardRef.current.onCompositionStart(),
      onCompositionEnd: () => imeGuardRef.current.onCompositionEnd(),
      onKeyDown: (event) =>
        handleInlineRenameKeyDown(
          event,
          imeGuardRef.current,
          () => void commitRename(false),
          cancelRename,
        ),
      onBlur: () => void commitRename(true),
    },
  };
}
