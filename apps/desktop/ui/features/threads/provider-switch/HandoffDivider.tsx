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
import { AppSpinner } from "@/components/Spinner";
import { extractErrorMessage } from "@/i18n";
import { providerDisplayLabel } from "@/lib/providerDescriptors";
import { useSettingsStore } from "@/state";

export type HandoffTurnItem = Extract<TurnItem, { kind: "handoff" }>;

// Maps a persisted `ContextHandoffStrategy` to its localized short pill label.
function strategyLabelKey(strategy: ContextHandoffStrategy) {
  switch (strategy) {
    case "same_identity_resume":
      return "providerSwitch.dividerStrategySameIdentity" as const;
    case "delta_resume":
      return "providerSwitch.dividerStrategyDeltaResume" as const;
    case "fresh_start":
      return "providerSwitch.dividerStrategyFresh" as const;
    default:
      return "providerSwitch.dividerStrategyFull" as const;
  }
}

// Resolves a friendly provider instance label while falling back gracefully when an instance was removed.
function resolveInstanceLabel(
  instanceId: string,
  instances: Readonly<Record<string, { displayName: string }>>,
): string {
  const configured = instances[instanceId]?.displayName?.trim();
  if (configured) return configured;
  return providerDisplayLabel(instanceId);
}

export interface HandoffDividerBodyProps {
  item: HandoffTurnItem;
  fromLabel?: string;
  toLabel?: string;
  expanded: boolean;
  loading: boolean;
  error: string | null;
  record: ThreadContextHandoffRecord | null;
  onToggleExpand: () => void;
}

// Pure presentational body for one committed `TurnItem::Handoff` divider and its expandable audit panel.
export function HandoffDividerBody({
  item,
  fromLabel,
  toLabel,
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
              from: fromLabel ?? providerDisplayLabel(item.fromInstanceId),
              to: toLabel ?? providerDisplayLabel(item.toInstanceId),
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
              <AppSpinner className="size-3" />
              <span>{t("providerSwitch.dividerLoadingText")}</span>
            </div>
          )}
          {error && (
            <div className="text-destructive-surface-foreground">
              {error || t("providerSwitch.dividerLoadError")}
            </div>
          )}
          {!loading && !error && (
            <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-xs text-muted-foreground [scrollbar-gutter:stable]">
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
  const providerInstances = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const targetKey = `${threadId}:${item.handoffId}`;
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fetched, setFetched] = useState<{
    key: string;
    record: ThreadContextHandoffRecord | null;
  } | null>(null);

  const record =
    initialRecord ?? (fetched?.key === targetKey ? fetched.record : null);
  const hasRecordForKey = initialRecord !== null || fetched?.key === targetKey;

  // Loads verbatim handoff text once when expanded for the current targetKey, cancelling cleanly on collapse/unmount/prop change.
  useEffect(() => {
    setError(null);
    if (!expanded || hasRecordForKey) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    void getThreadContextHandoff({
      threadId,
      handoffId: item.handoffId,
    })
      .then((loaded) => {
        if (cancelled) return;
        setFetched({ key: targetKey, record: loaded });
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
      setLoading(false);
    };
  }, [expanded, hasRecordForKey, targetKey, threadId, item.handoffId]);

  // Toggles the verbatim handoff audit drawer without discarding already-fetched text.
  const handleToggleExpand = () => {
    setExpanded((prev) => !prev);
  };

  return (
    <HandoffDividerBody
      item={item}
      fromLabel={resolveInstanceLabel(item.fromInstanceId, providerInstances)}
      toLabel={resolveInstanceLabel(item.toInstanceId, providerInstances)}
      expanded={expanded}
      loading={loading}
      error={error}
      record={record}
      onToggleExpand={handleToggleExpand}
    />
  );
}
