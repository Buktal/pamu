/**
 * Compact single-line Subagent summary row rendered inside the parent conversation timeline.
 * Displays status avatar, name, role/task title, running shimmer step, and terminal/error badge;
 * clicking opens or focuses the corresponding read-only subagent detail tab in the right side pane.
 */

import type { SubagentStatus, TurnItem } from "@pamu/contracts";
import { cn } from "cn";
import { Check, CircleStop } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import type { TranslationKey } from "@/i18n";
import { useLayoutStore } from "@/state";

const SUBAGENT_IDENTITY_ACCENTS = [
  { bg: "bg-provider-accent-blue", text: "text-provider-accent-blue" },
  { bg: "bg-provider-accent-cyan", text: "text-provider-accent-cyan" },
  { bg: "bg-provider-accent-amber", text: "text-provider-accent-amber" },
  { bg: "bg-provider-accent-violet", text: "text-provider-accent-violet" },
  { bg: "bg-provider-accent-emerald", text: "text-provider-accent-emerald" },
  { bg: "bg-provider-accent-orange", text: "text-provider-accent-orange" },
  { bg: "bg-provider-accent-rose", text: "text-provider-accent-rose" },
  { bg: "bg-provider-accent-slate", text: "text-provider-accent-slate" },
] as const;

// Maps a subagent role or name deterministically onto one semantic identity accent palette entry.
export function resolveSubagentAccent(identityKey: string) {
  let hash = 0;
  for (let i = 0; i < identityKey.length; i += 1) {
    hash = (hash * 31 + identityKey.charCodeAt(i)) >>> 0;
  }
  return (
    SUBAGENT_IDENTITY_ACCENTS[hash % SUBAGENT_IDENTITY_ACCENTS.length] ??
    SUBAGENT_IDENTITY_ACCENTS[0]
  );
}

export type SubagentSummaryRowItem = Extract<
  TurnItem,
  { kind: "subagent_summary" }
>;

export interface SubagentRowControls {
  canCancel: boolean;
  cancellingIds: ReadonlySet<string>;
  onCancel: (nativeSubagentId: string) => void;
}

export interface SubagentSummaryRowProps {
  threadId?: string;
  turnId?: string;
  item: SubagentSummaryRowItem;
  canCancel?: boolean;
  cancelling?: boolean;
  onCancel?: () => void;
  onOpenDetail?: (item: SubagentSummaryRowItem) => void;
}

export const SUBAGENT_STATUS_DOT_CLASSES: Record<SubagentStatus, string> = {
  pending: "bg-info",
  running: "bg-info",
  waiting: "bg-warning",
  idle: "bg-muted-foreground",
  completed: "bg-success",
  failed: "bg-destructive",
  cancelled: "bg-muted-foreground",
  interrupted: "bg-warning",
};

export const SUBAGENT_STATUS_LABEL_KEYS: Record<
  SubagentStatus,
  TranslationKey
> = {
  pending: "subagents.statusPending",
  running: "subagents.statusRunning",
  waiting: "subagents.statusWaiting",
  idle: "subagents.statusIdle",
  completed: "subagents.statusCompleted",
  failed: "subagents.statusFailed",
  cancelled: "subagents.statusCancelled",
  interrupted: "subagents.statusInterrupted",
};

// Returns true while a subagent is pending, actively running, or waiting on user approval.
export function isSubagentActiveStatus(status: SubagentStatus): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

// Resolves a compact tab title for one subagent detail tab.
export function resolveSubagentTabTitle(item: SubagentSummaryRowItem): string {
  const name = item.name.trim();
  const title = item.taskTitle?.trim();
  if (name && title && title !== name) {
    return `${name} · ${title}`;
  }
  return name || title || item.nativeSubagentId;
}

// Identity-colored 16px squircle face avatar with a bottom-left terminal outcome badge.
export function SubagentStatusAvatar({
  name = "subagent",
  status,
  showResultBadge = true,
  ringClassName = "ring-background",
  className,
}: {
  name?: string;
  status: SubagentStatus;
  showResultBadge?: boolean;
  ringClassName?: string;
  className?: string;
}) {
  const accent = resolveSubagentAccent(name);
  const badgeKind = !showResultBadge
    ? null
    : status === "completed"
      ? "completed"
      : status === "failed"
        ? "failed"
        : status === "cancelled" || status === "interrupted"
          ? "stopped"
          : null;

  return (
    <span
      data-status={status}
      className={cn(
        "relative inline-flex size-4 shrink-0 items-center justify-center rounded-[5px] text-primary-foreground",
        accent.bg,
        className,
      )}
    >
      <span className="flex items-center gap-[2.5px]" aria-hidden="true">
        <span className="h-[5px] w-[2.5px] rounded-full bg-current" />
        <span className="h-[5px] w-[2.5px] rounded-full bg-current" />
      </span>
      {badgeKind && (
        <span
          className={cn(
            "absolute -bottom-0.5 -left-0.5 flex size-2.5 items-center justify-center rounded-full ring-[1.5px]",
            ringClassName,
            badgeKind === "completed"
              ? "bg-success text-destructive-foreground"
              : badgeKind === "failed"
                ? "bg-destructive text-destructive-foreground"
                : "bg-subtle-foreground text-background",
          )}
        >
          {badgeKind === "completed" ? (
            <Check className="size-1.5 stroke-[3]" />
          ) : badgeKind === "failed" ? (
            <span className="text-xs leading-none font-bold">!</span>
          ) : (
            <span className="size-1 rounded-[1px] bg-current" />
          )}
        </span>
      )}
    </span>
  );
}

// Renders one single-line subagent summary row that opens/focuses a read-only detail tab in the side pane.
export function SubagentSummaryRow({
  threadId = "",
  turnId = "",
  item,
  canCancel = false,
  cancelling = false,
  onCancel,
  onOpenDetail,
}: SubagentSummaryRowProps) {
  const { t } = useTranslation();

  const isActive = isSubagentActiveStatus(item.status);
  const statusLabel = t(SUBAGENT_STATUS_LABEL_KEYS[item.status]);
  const identityKey = item.role || item.name;
  const accent = resolveSubagentAccent(identityKey);
  const showCancelButton =
    isActive && item.canCancel && Boolean(canCancel && onCancel);

  const handleOpenDetail = () => {
    if (onOpenDetail) {
      onOpenDetail(item);
      return;
    }
    if (!threadId) return;
    useLayoutStore.getState().openSubagentTab({
      threadId,
      turnId,
      itemId: item.id,
      subagentId: item.subagentId,
      nativeSubagentId: item.nativeSubagentId,
      title: resolveSubagentTabTitle(item),
    });
  };

  return (
    <div
      data-testid="subagent-summary-row"
      data-subagent-id={item.subagentId}
      data-subagent-status={item.status}
      className="flex min-w-0 items-center gap-2"
    >
      <Pressable
        type="button"
        data-testid="subagent-summary-open-button"
        onClick={handleOpenDetail}
        aria-label={t("subagents.openDetailAria", { name: item.name })}
        className="group/subagent inline-flex min-w-0 max-w-full cursor-pointer items-center gap-2 self-start rounded-md py-0.5 text-left text-base leading-[1.5] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <SubagentStatusAvatar name={identityKey} status={item.status} />
        <span
          className={cn("max-w-36 shrink-0 truncate font-normal", accent.text)}
        >
          {item.name}
        </span>
        {item.taskTitle && (
          <span className="min-w-0 truncate text-subtle-foreground transition-colors group-hover/subagent:text-foreground">
            {item.taskTitle}
          </span>
        )}
        {isActive && item.summary && item.summary !== item.taskTitle && (
          <span
            data-testid="subagent-live-step"
            className="min-w-0 truncate text-base text-subtle-foreground pamu-shimmer-text"
          >
            {item.summary}
          </span>
        )}
        {item.status !== "running" && item.status !== "completed" && (
          <span
            className={cn(
              "shrink-0 text-sm transition-colors",
              item.status === "failed"
                ? "text-destructive"
                : "text-subtle-foreground group-hover/subagent:text-foreground",
            )}
          >
            {statusLabel}
          </span>
        )}
      </Pressable>

      {showCancelButton && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={`subagent-cancel-${item.nativeSubagentId}`}
          aria-label={t("subagents.stopActionAria", { name: item.name })}
          disabled={cancelling}
          onClick={onCancel}
          className="h-6 shrink-0 gap-1 px-1.5 text-sm text-muted-foreground hover:text-destructive"
        >
          {cancelling ? (
            <Spinner className="size-3" />
          ) : (
            <CircleStop className="size-3.5" />
          )}
          <span>
            {cancelling
              ? t("subagents.stoppingStatus")
              : t("subagents.stopAction")}
          </span>
        </Button>
      )}
    </div>
  );
}
