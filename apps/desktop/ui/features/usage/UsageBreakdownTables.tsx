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
import { clamp } from "es-toolkit";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { Progress } from "@/components/ui/progress";
import {
  formatCompactTokens,
  formatPercent,
  formatUsageUsd,
} from "@/lib/format";

const PROVIDER_DISPLAY_NAMES: Record<string, string> = {
  claude: "Claude Code",
  codex: "Codex",
  antigravity: "Antigravity",
  opencode: "OpenCode",
  pi: "Pi",
  acp: "Custom ACP",
};

// Maps raw provider IDs (e.g. "claude", "opencode") to human-readable display names.
export function formatUsageProviderName(provider: string): string {
  return PROVIDER_DISPLAY_NAMES[provider.toLowerCase()] ?? provider;
}

const CONFIDENCE_TONE: Record<CostConfidence, StatusBadgeTone> = {
  known: "success",
  estimated: "info",
  unknown: "neutral",
};

// Renders a compact semantic confidence badge (`Known` / `Estimated` / `Unknown`).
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
    <StatusBadge
      tone={CONFIDENCE_TONE[confidence]}
      data-confidence={confidence}
    >
      {label}
    </StatusBadge>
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
    <section className="flex flex-col gap-3 rounded-xl bg-surface p-4">
      <h2 className="text-base font-medium text-foreground">
        {t("usage.tableProvidersTitle")}
      </h2>
      {providers.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border-subtle text-sm text-muted-foreground">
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
                        {formatUsageProviderName(row.provider)}
                      </span>
                      {row.instanceId && row.instanceId !== row.provider && (
                        <span className="text-sm text-muted-foreground">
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
                          row.cost.totalPricedCostNanodollars,
                          row.cost.confidence,
                          unknownLabel,
                        )}
                      </span>
                      {row.cost.confidence !== "known" && (
                        <CostConfidenceBadge confidence={row.cost.confidence} />
                      )}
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
    <section className="flex flex-col gap-3 rounded-xl bg-surface p-4">
      <h2 className="text-base font-medium text-foreground">
        {t("usage.tableModelsTitle")}
      </h2>
      {models.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border-subtle text-sm text-muted-foreground">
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
                const sharePct = Math.round(clamp(row.tokenShare, 0, 1) * 100);
                return (
                  <tr key={`${row.provider}:${row.modelId}`}>
                    <td className="py-2.5 pr-3 font-mono text-sm text-foreground">
                      {row.modelId}
                    </td>
                    <td className="py-2.5 px-3 text-muted-foreground">
                      {formatUsageProviderName(row.provider)}
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="flex items-center gap-2">
                        <Progress
                          value={sharePct}
                          aria-label={row.modelId}
                          className="w-20 gap-0 [&_[data-slot=progress-track]]:h-1.5 [&_[data-slot=progress-track]]:bg-background [&_[data-slot=progress-indicator]]:bg-info"
                        />
                        <span className="font-mono text-sm tabular-nums text-muted-foreground">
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
                            row.cost.totalPricedCostNanodollars,
                            row.cost.confidence,
                            unknownLabel,
                          )}
                        </span>
                        {row.cost.confidence !== "known" && (
                          <CostConfidenceBadge
                            confidence={row.cost.confidence}
                          />
                        )}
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
  const canJump = Boolean(row.threadId && !row.threadDeleted && onOpenThread);

  return (
    <tr>
      <td className="max-w-xs py-2.5 pr-3">
        <div className="flex items-center gap-2">
          {canJump ? (
            <Pressable
              type="button"
              onClick={() => row.threadId && onOpenThread?.(row.threadId)}
              className="truncate text-left font-medium text-foreground hover:underline"
            >
              {title}
            </Pressable>
          ) : (
            <span className="truncate font-medium text-muted-foreground">
              {title}
            </span>
          )}
          {row.threadDeleted && (
            <StatusBadge
              tone="neutral"
              data-testid="usage-thread-deleted-badge"
              className="shrink-0 font-normal"
            >
              {t("usage.threadDeletedBadge")}
            </StatusBadge>
          )}
        </div>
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
              row.cost.totalPricedCostNanodollars,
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
    <section className="flex flex-col gap-3 rounded-xl bg-surface p-4">
      <h2 className="text-base font-medium text-foreground">
        {t("usage.tableThreadsTitle", { limit: USAGE_THREAD_RANKING_LIMIT })}
      </h2>
      {threads.length === 0 ? (
        <p className="py-4 text-sm text-muted-foreground">
          {t("usage.emptyTable")}
        </p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-sm">
            <thead>
              <tr className="border-b border-border-subtle text-sm text-muted-foreground">
                <th className="py-2 pr-3 font-medium">
                  {t("usage.colThread")}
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
                  key={`${row.threadId ?? row.threadTitle}-${row.provider}-${row.lastCompletedAt}`}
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
