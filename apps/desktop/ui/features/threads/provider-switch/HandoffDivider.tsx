/**
 * Centered horizontal divider for cross-provider switches and transparent context handoff:
 * renders both the pre-send pending preview divider and committed `TurnItem.kind === "handoff"`
 * dividers with click-to-expand verbatim carried text loaded lazily via `getThreadContextHandoff`.
 */

import type {
  ContextHandoffStrategy,
  ThreadContextHandoffRecord,
  TurnItem,
} from "@pamu/contracts";
import { cn } from "cn";
import { ArrowRightLeft, ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { getThreadContextHandoff } from "@/agent/client";
import { Pressable } from "@/components/Button";
import { Spinner } from "@/components/ui/spinner";
import { extractErrorMessage } from "@/i18n";
import type { PendingProviderSwitchDraft } from "./providerSwitchStore";

export type HandoffTurnItem = Extract<TurnItem, { kind: "handoff" }>;

// Maps a persisted `ContextHandoffStrategy` to its localized short pill label.
function strategyLabelKey(strategy: ContextHandoffStrategy) {
  switch (strategy) {
    case "same_identity_resume":
      return "providerSwitch.dividerStrategySameIdentity" as const;
    case "fresh_start":
      return "providerSwitch.dividerStrategyFresh" as const;
    default:
      return "providerSwitch.dividerStrategyFull" as const;
  }
}

export interface PendingHandoffPreviewDividerProps {
  sourceLabel: string;
  draft: PendingProviderSwitchDraft;
}

// Renders a centered horizontal preview divider at the bottom of the timeline before the switched turn sends.
export function PendingHandoffPreviewDivider({
  sourceLabel,
  draft,
}: PendingHandoffPreviewDividerProps) {
  const { t } = useTranslation();
  const preview = draft.preview;

  let summaryText: string;
  if (preview?.sameContinuationIdentity) {
    summaryText = t("providerSwitch.pendingPreviewSameIdentity");
  } else if (!draft.carryContext || preview?.strategy === "fresh_start") {
    summaryText = t("providerSwitch.pendingPreviewFresh");
  } else if (preview && preview.estimatedOmittedTurns > 0) {
    summaryText = t("providerSwitch.pendingPreviewCarriedOmitted", {
      count: preview.estimatedCarriedTurns,
      omitted: preview.estimatedOmittedTurns,
    });
  } else {
    summaryText = t("providerSwitch.pendingPreviewCarried", {
      count: preview?.estimatedCarriedTurns ?? 0,
    });
  }

  return (
    <div
      data-testid="handoff-pending-preview"
      className="mx-auto my-2 flex w-full max-w-6xl items-center gap-3 px-6 text-xs text-muted-foreground"
    >
      <div className="h-px flex-1 bg-border-subtle" />
      <div className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-dashed border-border px-2.5 py-0.5">
        <ArrowRightLeft className="size-3 shrink-0 text-info" />
        <span className="truncate font-medium text-foreground">
          {t("providerSwitch.pendingPreviewDivider", {
            from: sourceLabel,
            to: draft.targetDisplayName,
          })}
        </span>
        <span className="shrink-0 text-subtle-foreground">·</span>
        <span className="shrink-0 text-muted-foreground">{summaryText}</span>
      </div>
      <div className="h-px flex-1 bg-border-subtle" />
    </div>
  );
}

export interface HandoffDividerBodyProps {
  item: HandoffTurnItem;
  expanded: boolean;
  loading: boolean;
  error: string | null;
  record: ThreadContextHandoffRecord | null;
  onToggleExpand: () => void;
}

// Pure presentational body for one committed `TurnItem::Handoff` divider and its expandable audit panel.
export function HandoffDividerBody({
  item,
  expanded,
  loading,
  error,
  record,
  onToggleExpand,
}: HandoffDividerBodyProps) {
  const { t } = useTranslation();

  return (
    <div data-testid="handoff-divider" className="my-1.5 flex flex-col gap-1.5">
      <div className="flex items-center gap-3">
        <div className="h-px flex-1 bg-border-subtle" />
        <Pressable
          type="button"
          data-testid="handoff-divider-toggle"
          aria-expanded={expanded}
          aria-label={
            expanded
              ? t("providerSwitch.dividerCollapseLabel")
              : t("providerSwitch.dividerExpandLabel")
          }
          onClick={onToggleExpand}
          className="group/handoff inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-border-subtle bg-surface px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ArrowRightLeft className="size-3 shrink-0 text-subtle-foreground transition-colors group-hover/handoff:text-foreground" />
          <span className="truncate font-medium text-foreground">
            {t("providerSwitch.dividerRoute", {
              from: item.fromInstanceId,
              to: item.toInstanceId,
            })}
          </span>
          <span className="shrink-0 text-subtle-foreground">·</span>
          <span className="shrink-0">{t(strategyLabelKey(item.strategy))}</span>
          {item.carriedTurnCount > 0 && (
            <>
              <span className="shrink-0 text-subtle-foreground">·</span>
              <span className="shrink-0">
                {t("providerSwitch.dividerCarriedTurns", {
                  count: item.carriedTurnCount,
                })}
              </span>
            </>
          )}
          {item.omittedTurnCount > 0 && (
            <span className="shrink-0 text-subtle-foreground">
              (
              {t("providerSwitch.dividerOmittedTurns", {
                count: item.omittedTurnCount,
              })}
              )
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-subtle-foreground transition-transform",
              expanded && "rotate-90 text-foreground",
            )}
          />
        </Pressable>
        <div className="h-px flex-1 bg-border-subtle" />
      </div>

      {expanded && (
        <div
          data-testid="handoff-verbatim-panel"
          className="mx-auto w-full max-w-2xl rounded-xl border border-border-subtle bg-surface px-3.5 py-2.5 text-xs"
        >
          {loading && (
            <div className="flex items-center gap-2 text-muted-foreground">
              <Spinner className="size-3" />
              <span>{t("providerSwitch.dividerLoadingText")}</span>
            </div>
          )}
          {error && (
            <div className="text-destructive">
              {error || t("providerSwitch.dividerLoadError")}
            </div>
          )}
          {!loading && !error && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground">
              {record?.carriedText?.trim()
                ? record.carriedText
                : t("providerSwitch.dividerEmptyText")}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export interface HandoffDividerProps {
  threadId: string;
  item: HandoffTurnItem;
  initialRecord?: ThreadContextHandoffRecord | null;
}

// Stateful wrapper loading verbatim handoff text on first click from `getThreadContextHandoff`.
export function HandoffDivider({
  threadId,
  item,
  initialRecord = null,
}: HandoffDividerProps) {
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [record, setRecord] = useState<ThreadContextHandoffRecord | null>(
    initialRecord,
  );
  const targetKey = `${threadId}:${item.handoffId}`;
  const [loadedKey, setLoadedKey] = useState<string | null>(
    initialRecord ? targetKey : null,
  );

  // Resets cached verbatim record only when the divider identity or initialRecord prop changes.
  useEffect(() => {
    setRecord(initialRecord);
    setLoadedKey(initialRecord ? targetKey : null);
    setError(null);
    setLoading(false);
  }, [targetKey, initialRecord]);

  // Loads verbatim handoff text once when expanded for the current targetKey, cancelling on unmount or prop change.
  useEffect(() => {
    if (!expanded || loadedKey === targetKey) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void getThreadContextHandoff({
      threadId,
      handoffId: item.handoffId,
    })
      .then((loaded) => {
        if (cancelled) return;
        setRecord(loaded);
        setLoadedKey(targetKey);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(extractErrorMessage(err));
      })
      .finally(() => {
        if (cancelled) return;
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [expanded, loadedKey, targetKey, threadId, item.handoffId]);

  // Toggles the verbatim handoff audit drawer without discarding already-fetched text.
  const handleToggleExpand = () => {
    setExpanded((prev) => !prev);
  };

  return (
    <HandoffDividerBody
      item={item}
      expanded={expanded}
      loading={loading}
      error={error}
      record={record}
      onToggleExpand={handleToggleExpand}
    />
  );
}
