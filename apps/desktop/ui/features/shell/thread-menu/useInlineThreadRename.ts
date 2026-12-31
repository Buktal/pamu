/**
 * Shared inline thread rename state machine for sidebar rows and the TitleBar.
 * Manages draft state, validation toasts, CJK IME composition guards, active-thread-switch
 * cancellation, and failed-save focus recovery without emitting duplicate command error toasts.
 */

import { MAX_THREAD_TITLE_CHARS, type Thread } from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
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
  onFocus: () => void;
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
  commitRename: (
    allowEmptyCancel: boolean,
    options?: { fromBlur?: boolean },
  ) => Promise<void>;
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
    if (event.key === "Escape" || event.key === "Process") {
      event.stopPropagation();
    }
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

// Restores focus after a failed save flips `savingRename` back to false and re-enables the input.
function useInlineRenameEffects(params: {
  editing: boolean;
  savingRename: boolean;
  pendingFocusRecovery: boolean;
  threadId: string | undefined;
  inputRef: React.RefObject<HTMLInputElement | null>;
  imeGuardRef: React.RefObject<ImeCompositionGuard>;
  editingThreadRef: React.RefObject<Thread | null>;
  onClearPendingFocus: () => void;
  onThreadSwitched: () => void;
}): void {
  const {
    editing,
    savingRename,
    pendingFocusRecovery,
    threadId,
    inputRef,
    imeGuardRef,
    editingThreadRef,
    onClearPendingFocus,
    onThreadSwitched,
  } = params;

  useInlineRenameFocusEffect(editing, inputRef, imeGuardRef);

  useEffect(() => {
    if (!pendingFocusRecovery || savingRename || !editing) return;
    onClearPendingFocus();
    inputRef.current?.focus();
  }, [
    pendingFocusRecovery,
    savingRename,
    editing,
    inputRef,
    onClearPendingFocus,
  ]);

  useEffect(() => {
    if (editing && threadId !== editingThreadRef.current?.id) {
      onThreadSwitched();
    }
  }, [editing, threadId, editingThreadRef, onThreadSwitched]);
}

// Validates and persists one inline rename draft with stale-token isolation and focus recovery.
async function executeInlineRenameCommit(params: {
  allowEmptyCancel: boolean;
  fromBlur: boolean;
  thread: Thread | null;
  onRename?: (thread: Thread, title: string) => Promise<boolean>;
  draftTitle: string;
  savingRename: boolean;
  editingThreadRef: { current: Thread | null };
  renameSettledRef: { current: boolean };
  sessionTokenRef: { current: number };
  inputRef: React.RefObject<HTMLInputElement | null>;
  cancelRename: () => void;
  setHasError: (next: boolean) => void;
  setSavingRename: (next: boolean) => void;
  setEditing: (next: boolean) => void;
  setPendingFocusRecovery: (next: boolean) => void;
  emptyErrorMessage: string;
  tooLongErrorMessage: string;
}): Promise<void> {
  const {
    allowEmptyCancel,
    fromBlur,
    thread,
    onRename,
    draftTitle,
    savingRename,
    editingThreadRef,
    renameSettledRef,
    sessionTokenRef,
    inputRef,
    cancelRename,
    setHasError,
    setSavingRename,
    setEditing,
    setPendingFocusRecovery,
    emptyErrorMessage,
    tooLongErrorMessage,
  } = params;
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
  // Prefer the live DOM value on blur/compositionend so recent IME commits are never overwritten by stale React state.
  const effectiveDraft = fromBlur
    ? (inputRef.current?.value ?? draftTitle)
    : draftTitle;
  const action = evaluateInlineRenameDraft(
    effectiveDraft,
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
      action.reason === "empty" ? emptyErrorMessage : tooLongErrorMessage,
    );
    if (!fromBlur) inputRef.current?.focus();
    return;
  }
  const activeToken = sessionTokenRef.current;
  renameSettledRef.current = true;
  setSavingRename(true);
  setHasError(false);
  const saved = await onRename(targetThread, action.title);
  if (sessionTokenRef.current !== activeToken) return;
  setSavingRename(false);
  if (saved) {
    editingThreadRef.current = null;
    setEditing(false);
  } else {
    renameSettledRef.current = false;
    setHasError(true);
    setPendingFocusRecovery(true);
  }
}

// Creates IME-safe blur and composition-end commit handlers so CJK commits never strand editing mode.
function createImeBlurBindings(params: {
  imeGuardRef: React.RefObject<ImeCompositionGuard>;
  inputRef: React.RefObject<HTMLInputElement | null>;
  pendingBlurCommitRef: React.RefObject<boolean>;
  blurGraceTimerRef: React.RefObject<ReturnType<typeof setTimeout> | null>;
  clearPendingBlur: () => void;
  onBlurCommit: () => void;
}) {
  const {
    imeGuardRef,
    inputRef,
    pendingBlurCommitRef,
    blurGraceTimerRef,
    clearPendingBlur,
    onBlurCommit,
  } = params;
  const flushIfUnfocused = () => {
    if (imeGuardRef.current.isComposing()) return;
    if (
      pendingBlurCommitRef.current &&
      document.activeElement !== inputRef.current
    ) {
      clearPendingBlur();
      onBlurCommit();
    }
  };
  return {
    onCompositionEnd: () => {
      imeGuardRef.current.onCompositionEnd();
      flushIfUnfocused();
    },
    onBlur: () => {
      if (imeGuardRef.current.isComposingOrRecentlyEnded()) {
        clearPendingBlur();
        pendingBlurCommitRef.current = true;
        blurGraceTimerRef.current = globalThis.setTimeout(flushIfUnfocused, 80);
        return;
      }
      clearPendingBlur();
      onBlurCommit();
    },
  };
}

// Owns the delayed blur-commit grace timer so CJK IME commits flush cleanly without stranding edit mode.
function useInlineBlurGrace(params: {
  imeGuardRef: React.RefObject<ImeCompositionGuard>;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onBlurCommit: () => void;
}) {
  const onBlurCommitRef = useRef(params.onBlurCommit);
  onBlurCommitRef.current = params.onBlurCommit;
  const pendingBlurCommitRef = useRef(false);
  const blurGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clearPendingBlur = useCallback(() => {
    pendingBlurCommitRef.current = false;
    if (blurGraceTimerRef.current !== null) {
      globalThis.clearTimeout(blurGraceTimerRef.current);
      blurGraceTimerRef.current = null;
    }
  }, []);
  useEffect(() => () => clearPendingBlur(), [clearPendingBlur]);
  const imeBlur = createImeBlurBindings({
    imeGuardRef: params.imeGuardRef,
    inputRef: params.inputRef,
    pendingBlurCommitRef,
    blurGraceTimerRef,
    clearPendingBlur,
    onBlurCommit: () => onBlurCommitRef.current(),
  });
  return { clearPendingBlur, imeBlur };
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
  const [pendingFocusRecovery, setPendingFocusRecovery] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  const renameSettledRef = useRef(false);
  const editingThreadRef = useRef<Thread | null>(null);
  const sessionTokenRef = useRef(0);

  const renameAllowed = Boolean(canRename && thread && onRename);

  const commitRename = (
    allowEmptyCancel: boolean,
    options?: { fromBlur?: boolean },
  ) =>
    executeInlineRenameCommit({
      allowEmptyCancel,
      fromBlur: Boolean(options?.fromBlur),
      thread,
      onRename,
      draftTitle,
      savingRename,
      editingThreadRef,
      renameSettledRef,
      sessionTokenRef,
      inputRef,
      cancelRename,
      setHasError,
      setSavingRename,
      setEditing,
      setPendingFocusRecovery,
      emptyErrorMessage: t("sidebar.renameEmptyError"),
      tooLongErrorMessage: t("sidebar.renameTooLongError", {
        max: MAX_THREAD_TITLE_CHARS,
      }),
    });

  const { clearPendingBlur, imeBlur } = useInlineBlurGrace({
    imeGuardRef,
    inputRef,
    onBlurCommit: () => void commitRename(true, { fromBlur: true }),
  });

  const cancelRename = () => {
    clearPendingBlur();
    sessionTokenRef.current += 1;
    renameSettledRef.current = true;
    editingThreadRef.current = null;
    setPendingFocusRecovery(false);
    setSavingRename(false);
    setEditing(false);
    setHasError(false);
  };

  useInlineRenameEffects({
    editing,
    savingRename,
    pendingFocusRecovery,
    threadId: thread?.id,
    inputRef,
    imeGuardRef,
    editingThreadRef,
    onClearPendingFocus: () => setPendingFocusRecovery(false),
    onThreadSwitched: cancelRename,
  });

  const beginRename = () => {
    if (!renameAllowed || !thread) return;
    clearPendingBlur();
    sessionTokenRef.current += 1;
    renameSettledRef.current = false;
    editingThreadRef.current = thread;
    onBeginRename?.();
    setDraftTitle(thread.title ?? "");
    setPendingFocusRecovery(false);
    setSavingRename(false);
    setHasError(false);
    setEditing(true);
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
      onFocus: clearPendingBlur,
      onKeyDown: (event) =>
        handleInlineRenameKeyDown(
          event,
          imeGuardRef.current,
          () => void commitRename(false),
          cancelRename,
        ),
      ...imeBlur,
    },
  };
}
