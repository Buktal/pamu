/**
 * Provider, Model, and Top Threads breakdown tables for Settings -> Usage Stats -> App Usage.
 * Preserves three-state cost honesty and renders deleted Pamu threads via `threadTitle` snapshots.
 */
import type {
  CostConfidence,
  UsageModelBreakdown,
  UsageProviderBreakdown,
  UsageThreadBreakdown,
} from "@pamu/contracts";
import { USAGE_THREAD_RANKING_LIMIT } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import {
  confidenceBadgeClass,
  formatCompactTokens,
  formatPercent,
  formatUsageUsd,
} from "./format";

// Renders a compact semantic confidence pill (`Known` / `Estimated` / `Unknown`).
export function CostConfidenceBadge({
  confidence,
}: {
  confidence: CostConfidence;
}) {
  const { t } = useTranslation();
  const label =
    confidence === "known"
      ? t("usage.confidenceKnown")
      : confidence === "estimated"
        ? t("usage.confidenceEstimated")
        : t("usage.confidenceUnknown");

  return (
    <span
      data-confidence={confidence}
      className={cn(
        "inline-flex items-center rounded-full px-2 py-0.5 text-ui-xs font-medium",
        confidenceBadgeClass(confidence),
      )}
    >
      {label}
    </span>
  );
}

// Renders the Provider breakdown table.
export function ProviderBreakdownTable({
  providers,
}: {
  providers: readonly UsageProviderBreakdown[];
}) {
  const { t } = useTranslation();
  const unknownLabel = t("usage.confidenceUnknown");

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
      <h2 className="text-ui-base font-medium text-foreground">
        {t("usage.tableProvidersTitle")}
      </h2>
      {providers.length === 0 ? (
        <p className="py-4 text-ui-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-ui-sm">
            <thead>
              <tr className="border-b border-border-subtle text-ui-xs text-subtle-foreground">
                <th className="py-2 pr-3 font-medium">
                  {t("usage.colProvider")}
                </th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colTurns")}
                </th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colTokens")}
                </th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colCacheHit")}
                </th>
                <th className="py-2 pl-3 text-right font-medium">
                  {t("usage.colCost")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {providers.map((row) => (
                <tr key={`${row.provider}:${row.instanceId ?? "ext"}`}>
                  <td className="py-2.5 pr-3">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-foreground">
                        {row.provider}
                      </span>
                      {row.instanceId && row.instanceId !== row.provider && (
                        <span className="text-ui-xs text-muted-foreground">
                          ({row.instanceId})
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-muted-foreground">
                    {row.turns.toLocaleString()}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-foreground">
                    {formatCompactTokens(row.tokens.totalTokens)}
                  </td>
                  <td className="py-2.5 px-3 text-right font-mono tabular-nums text-muted-foreground">
                    {formatPercent(row.cacheHitRate)}
                  </td>
                  <td className="py-2.5 pl-3 text-right">
                    <div className="inline-flex items-center justify-end gap-2">
                      <span className="font-mono tabular-nums text-foreground">
                        {formatUsageUsd(
                          row.cost.totalPricedCostUsd,
                          row.cost.confidence,
                          unknownLabel,
                        )}
                      </span>
                      <CostConfidenceBadge confidence={row.cost.confidence} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// Renders the Model breakdown table with share bars and three-state cost badges.
export function ModelBreakdownTable({
  models,
}: {
  models: readonly UsageModelBreakdown[];
}) {
  const { t } = useTranslation();
  const unknownLabel = t("usage.confidenceUnknown");

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
      <h2 className="text-ui-base font-medium text-foreground">
        {t("usage.tableModelsTitle")}
      </h2>
      {models.length === 0 ? (
        <p className="py-4 text-ui-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-ui-sm">
            <thead>
              <tr className="border-b border-border-subtle text-ui-xs text-subtle-foreground">
                <th className="py-2 pr-3 font-medium">{t("usage.colModel")}</th>
                <th className="py-2 px-3 font-medium">
                  {t("usage.colProvider")}
                </th>
                <th className="py-2 px-3 font-medium">{t("usage.colShare")}</th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colTokens")}
                </th>
                <th className="py-2 pl-3 text-right font-medium">
                  {t("usage.colCost")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {models.map((row) => {
                const sharePct = Math.round(
                  Math.max(0, Math.min(1, row.tokenShare)) * 100,
                );
                return (
                  <tr key={`${row.provider}:${row.modelId}`}>
                    <td className="py-2.5 pr-3 font-mono text-ui-xs text-foreground">
                      {row.modelId}
                    </td>
                    <td className="py-2.5 px-3 text-muted-foreground">
                      {row.provider}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-2">
                        <div className="h-1.5 w-20 overflow-hidden rounded-full bg-surface">
                          <div
                            className="h-full rounded-full bg-info"
                            style={{ width: `${sharePct}%` }}
                          />
                        </div>
                        <span className="font-mono text-ui-xs tabular-nums text-muted-foreground">
                          {sharePct}%
                        </span>
                      </div>
                    </td>
                    <td className="py-2.5 px-3 text-right font-mono tabular-nums text-foreground">
                      {formatCompactTokens(row.tokens.totalTokens)}
                    </td>
                    <td className="py-2.5 pl-3 text-right">
                      <div className="inline-flex items-center justify-end gap-2">
                        <span className="font-mono tabular-nums text-foreground">
                          {formatUsageUsd(
                            row.cost.totalPricedCostUsd,
                            row.cost.confidence,
                            unknownLabel,
                          )}
                        </span>
                        <CostConfidenceBadge confidence={row.cost.confidence} />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

// Renders one row inside the Top Threads breakdown table.
function ThreadBreakdownRow({
  row,
  unknownLabel,
  onOpenThread,
}: {
  row: UsageThreadBreakdown;
  unknownLabel: string;
  onOpenThread?: (threadId: string) => void;
}) {
  const { t } = useTranslation();
  const title = row.threadTitle || t("usage.threadUntitled");
  const canJump = Boolean(row.threadId && onOpenThread);

  return (
    <tr>
      <td className="max-w-xs py-2.5 pr-3">
        <div className="flex items-center gap-2">
          {canJump ? (
            <button
              type="button"
              onClick={() => row.threadId && onOpenThread?.(row.threadId)}
              className="truncate text-left font-medium text-foreground hover:underline"
            >
              {title}
            </button>
          ) : (
            <span className="truncate font-medium text-muted-foreground">
              {title}
            </span>
          )}
          {row.threadDeleted && (
            <span
              data-testid="usage-thread-deleted-badge"
              className="shrink-0 rounded-full bg-surface px-2 py-0.5 text-ui-xs text-subtle-foreground"
            >
              {t("usage.threadDeletedBadge")}
            </span>
          )}
        </div>
      </td>
      <td className="py-2.5 px-3 text-ui-xs text-muted-foreground">
        {row.origin === "pamu"
          ? t("usage.originPamu")
          : t("usage.originExternal")}
      </td>
      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-muted-foreground">
        {row.turns.toLocaleString()}
      </td>
      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-foreground">
        {formatCompactTokens(row.tokens.totalTokens)}
      </td>
      <td className="py-2.5 pl-3 text-right">
        <div className="inline-flex items-center justify-end gap-2">
          <span className="font-mono tabular-nums text-foreground">
            {formatUsageUsd(
              row.cost.totalPricedCostUsd,
              row.cost.confidence,
              unknownLabel,
            )}
          </span>
          <CostConfidenceBadge confidence={row.cost.confidence} />
        </div>
      </td>
    </tr>
  );
}

// Renders the Top Threads ranking table, preserving deleted thread snapshots and deep-linking live threads.
export function ThreadBreakdownTable({
  threads,
  onOpenThread,
}: {
  threads: readonly UsageThreadBreakdown[];
  onOpenThread?: (threadId: string) => void;
}) {
  const { t } = useTranslation();
  const unknownLabel = t("usage.confidenceUnknown");

  return (
    <section className="flex flex-col gap-3 rounded-xl border border-border-subtle bg-panel p-4">
      <h2 className="text-ui-base font-medium text-foreground">
        {t("usage.tableThreadsTitle", { limit: USAGE_THREAD_RANKING_LIMIT })}
      </h2>
      {threads.length === 0 ? (
        <p className="py-4 text-ui-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-ui-sm">
            <thead>
              <tr className="border-b border-border-subtle text-ui-xs text-subtle-foreground">
                <th className="py-2 pr-3 font-medium">
                  {t("usage.colThread")}
                </th>
                <th className="py-2 px-3 font-medium">
                  {t("usage.colOrigin")}
                </th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colTurns")}
                </th>
                <th className="py-2 px-3 text-right font-medium">
                  {t("usage.colTokens")}
                </th>
                <th className="py-2 pl-3 text-right font-medium">
                  {t("usage.colCost")}
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border-subtle">
              {threads.map((row) => (
                <ThreadBreakdownRow
                  key={`${row.threadId ?? row.threadTitle}-${row.provider}-${row.origin}-${row.lastCompletedAt}`}
                  row={row}
                  unknownLabel={unknownLabel}
                  onOpenThread={onOpenThread}
                />
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
