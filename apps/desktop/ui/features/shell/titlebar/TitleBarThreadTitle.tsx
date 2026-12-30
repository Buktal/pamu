/**
 * TitleBar left thread title cluster hosting the conversation icon, double-click
 * CJK-IME-safe inline title editor, archived status badge, unified `···` thread menu,
 * and stream recovery indicator.
 */

import type { Thread } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { AppSpinner } from "@/components/Spinner";
import { StatusBadge } from "@/components/StatusBadge";
import {
  InlineThreadRenameInput,
  ThreadActionDropdownMenu,
  type ThreadActionMenuProps,
  useInlineThreadRename,
} from "@/features/shell/thread-menu";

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

// Renders the active thread title cluster with optional inline rename and unified `···` menu.
export function TitleBarThreadTitle({
  title,
  isArchived = false,
  isRecovering,
  threadMenu = null,
}: TitleBarThreadTitleProps) {
  const { t } = useTranslation();
  const canRename = Boolean(threadMenu && !isArchived);
  const rename = useInlineThreadRename({
    thread: threadMenu?.thread ?? null,
    onRename: threadMenu?.onRename,
    canRename,
  });

  return (
    <div className="flex min-w-0 items-center gap-1 pl-2">
      {rename.editing ? (
        <InlineThreadRenameInput
          {...rename.inputProps}
          testId="titlebar-rename-input"
          className="h-7 w-56 font-medium sm:w-72"
        />
      ) : (
        <>
          <h1
            title={title}
            onDoubleClick={canRename ? rename.beginRename : undefined}
            className="max-w-[min(26rem,46cqw)] truncate text-base font-medium text-foreground"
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
              onBeginRename={canRename ? rename.beginRename : undefined}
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
