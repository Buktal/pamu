/** Shared rendering for every task category in the native exit barrier. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";
import { buildWorkSections, type WorkRow } from "./workRows";

// Renders one flat task row inside a recessed group container, highlighting only exceptional statuses.
function TaskRow({ row }: { row: WorkRow }) {
  return (
    <div
      data-testid={row.testId}
      className="flex items-center justify-between gap-3 px-3 py-2"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "truncate text-sm font-medium text-foreground",
            row.mono && "font-mono",
          )}
        >
          {row.title}
        </span>
        <span
          className={cn(
            "truncate text-xs text-muted-foreground",
            row.numericDetail && "font-mono tabular-nums",
          )}
        >
          {row.detail}
        </span>
      </div>
      {row.highlightStatus ? (
        <StatusBadge tone={row.tone} className="shrink-0">
          {row.status}
        </StatusBadge>
      ) : (
        <span className="shrink-0 text-xs text-subtle-foreground">
          {row.status}
        </span>
      )}
    </div>
  );
}

// Consumes the complete host summary without reconstructing or defaulting required fields.
export function TaskWorkSummary({
  summary,
  scrollable = true,
}: {
  summary: RuntimeExitSummary;
  scrollable?: boolean;
}) {
  const { t } = useTranslation();
  const sections = buildWorkSections(summary, t);
  if (sections.length === 0) return null;
  return (
    <div
      data-testid="task-work-summary"
      className={cn(
        "flex flex-col gap-3 py-0.5",
        scrollable && "max-h-64 overflow-y-auto",
      )}
    >
      {sections.map((section) => {
        const Icon = section.icon;
        return (
          <section
            key={section.id}
            data-testid={section.testId}
            className="flex flex-col gap-1.5"
          >
            <div className="flex items-center gap-1.5">
              {Icon && (
                <Icon
                  className={cn(
                    "size-3.5",
                    section.tone === "info"
                      ? "text-info-surface-foreground"
                      : "text-warning-surface-foreground",
                  )}
                />
              )}
              <span className="text-xs font-medium text-muted-foreground">
                {t(section.heading, { count: section.rows.length })}
              </span>
            </div>
            <div className="divide-y divide-border/50 rounded-lg bg-surface-recessed">
              {section.rows.map((row) => (
                <TaskRow key={row.id} row={row} />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
