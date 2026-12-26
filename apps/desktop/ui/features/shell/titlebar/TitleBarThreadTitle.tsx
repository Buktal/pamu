/**
 * TitleBar left thread title cluster hosting the conversation icon, double-click
 * CJK-IME-safe inline title editor, archived status badge, unified `···` thread menu,
 * and stream recovery indicator.
 */

import { MAX_THREAD_TITLE_CHARS, type Thread } from "@pamu/contracts";
import { cn } from "cn";
import { MessageSquare } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";
import {
  ThreadActionDropdownMenu,
  type ThreadActionMenuProps,
} from "@/features/shell/thread-menu";
import { validateThreadTitleInput } from "@/features/workspace/workspaceUtils";
import { createImeCompositionGuard, type ImeCompositionGuard } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";
import { appToast } from "@/state";

export interface TitleBarThreadTitleMenuConfig
  extends Omit<ThreadActionMenuProps, "onBeginRename"> {
  onRename: (thread: Thread, title: string) => Promise<boolean>;
}

interface TitleBarThreadTitleProps {
  title: string;
  isArchived?: boolean;
  isRecovering: boolean;
  threadMenu?: TitleBarThreadTitleMenuConfig | null;
}

// Renders the compact TitleBar inline rename input with IME protection and toast errors.
function TitleBarRenameInput({
  inputRef,
  draftTitle,
  savingRename,
  hasError,
  onChangeTitle,
  onCompositionStart,
  onCompositionEnd,
  onKeyDown,
  onBlur,
}: {
  inputRef: React.RefObject<HTMLInputElement | null>;
  draftTitle: string;
  savingRename: boolean;
  hasError: boolean;
  onChangeTitle: (value: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onBlur: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Input
      ref={inputRef}
      type="text"
      data-testid="titlebar-rename-input"
      value={draftTitle}
      maxLength={MAX_THREAD_TITLE_CHARS + 20}
      disabled={savingRename}
      aria-label={t("sidebar.renameInputLabel")}
      aria-invalid={hasError}
      onChange={(event) => onChangeTitle(event.target.value)}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      className={cn(
        "h-7 w-56 rounded-md border bg-input px-2 text-base font-semibold text-foreground sm:w-72 md:text-base focus-visible:ring-1",
        hasError
          ? "border-destructive focus-visible:ring-destructive"
          : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
      )}
    />
  );
}

// Renders the active thread title cluster with optional inline rename and unified `···` menu.
export function TitleBarThreadTitle({
  title,
  isArchived = false,
  isRecovering,
  threadMenu = null,
}: TitleBarThreadTitleProps) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [hasError, setHasError] = useState(false);
  const [savingRename, setSavingRename] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const imeGuardRef = useRef<ImeCompositionGuard>(createImeCompositionGuard());
  const renameSettledRef = useRef(false);
  const editingThreadRef = useRef<Thread | null>(null);

  const canRename = Boolean(threadMenu && !isArchived);

  useEffect(() => {
    if (!editing) {
      imeGuardRef.current.reset();
      return;
    }
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  // Cancels inline title editing whenever the active thread switches away from the edited thread.
  useEffect(() => {
    if (editing && threadMenu?.thread.id !== editingThreadRef.current?.id) {
      renameSettledRef.current = true;
      editingThreadRef.current = null;
      setEditing(false);
      setHasError(false);
    }
  }, [editing, threadMenu?.thread.id]);

  // Enters TitleBar inline rename pre-populated with the persisted thread title.
  const beginRename = () => {
    if (!threadMenu || isArchived) return;
    renameSettledRef.current = false;
    editingThreadRef.current = threadMenu.thread;
    setDraftTitle(threadMenu.thread.title ?? "");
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

  // Validates and saves the inline TitleBar rename, surfacing errors via toast so bar height stays fixed.
  const commitRename = async (allowEmptyCancel: boolean) => {
    const targetThread = editingThreadRef.current;
    if (
      !threadMenu ||
      !targetThread ||
      savingRename ||
      renameSettledRef.current
    )
      return;
    if (threadMenu.thread.id !== targetThread.id) {
      cancelRename();
      return;
    }
    const validation = validateThreadTitleInput(draftTitle);
    if (!validation.ok) {
      if (allowEmptyCancel && validation.reason === "empty") {
        cancelRename();
        return;
      }
      setHasError(true);
      appToast.error(
        validation.reason === "empty"
          ? t("sidebar.renameEmptyError")
          : t("sidebar.renameTooLongError"),
      );
      inputRef.current?.focus();
      return;
    }
    if (targetThread.isTitleLocked && validation.title === targetThread.title) {
      cancelRename();
      return;
    }
    renameSettledRef.current = true;
    setSavingRename(true);
    setHasError(false);
    const saved = await threadMenu.onRename(targetThread, validation.title);
    setSavingRename(false);
    if (saved) {
      editingThreadRef.current = null;
      setEditing(false);
    } else {
      renameSettledRef.current = false;
      setHasError(true);
      inputRef.current?.focus();
    }
  };

  // Handles Enter/Escape while yielding to active or recently finished CJK IME composition.
  const handleKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (
      isImeComposing(event.nativeEvent) ||
      imeGuardRef.current.isComposingOrRecentlyEnded()
    ) {
      return;
    }
    if (event.key === "Enter") {
      if (event.repeat) return;
      event.preventDefault();
      void commitRename(false);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      cancelRename();
    }
  };

  return (
    <div className="flex min-w-0 items-center gap-2 pl-1">
      <MessageSquare className="size-4 shrink-0 text-muted-foreground" />
      {editing ? (
        <TitleBarRenameInput
          inputRef={inputRef}
          draftTitle={draftTitle}
          savingRename={savingRename}
          hasError={hasError}
          onChangeTitle={(value) => {
            setDraftTitle(value);
            if (hasError) setHasError(false);
          }}
          onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
          onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
          onKeyDown={handleKeyDown}
          onBlur={() => void commitRename(true)}
        />
      ) : (
        <>
          <h1
            title={title}
            onDoubleClick={canRename ? beginRename : undefined}
            className="truncate text-base font-semibold text-foreground"
          >
            {title}
          </h1>
          {isArchived && (
            <StatusBadge tone="neutral" className="h-5 shrink-0 font-normal">
              {t("archive.archivedBadge")}
            </StatusBadge>
          )}
          {threadMenu && (
            <ThreadActionDropdownMenu
              {...threadMenu}
              onBeginRename={canRename ? beginRename : undefined}
            />
          )}
        </>
      )}
      {isRecovering && (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-info-surface-foreground">
          <AppSpinner className="size-3" />
          <span>{t("thread.recoveringStream")}</span>
        </span>
      )}
    </div>
  );
}
