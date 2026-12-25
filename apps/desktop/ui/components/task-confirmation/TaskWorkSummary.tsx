/** Shared rendering for every task category in the native exit barrier. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { cn } from "cn";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";
import { Separator } from "@/components/ui/separator";
import { buildWorkSections, type WorkRow } from "./workRows";

// Renders one consistently styled task row with its localized status.
function TaskRow({ row }: { row: WorkRow }) {
  return (
    <div
      data-testid={row.testId}
      className="flex items-center justify-between gap-2 rounded-xl border border-border-subtle bg-surface px-3 py-2"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <span
          className={cn(
            "truncate text-sm font-medium text-card-foreground",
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
      <StatusBadge tone={row.tone} className="shrink-0">
        {row.status}
      </StatusBadge>
    </div>
  );
}

// Consumes the complete host summary without reconstructing or defaulting required fields.
export function TaskWorkSummary({ summary }: { summary: RuntimeExitSummary }) {
  const { t } = useTranslation();
  const sections = buildWorkSections(summary, t);
  if (sections.length === 0) return null;
  return (
    <div
      data-testid="task-work-summary"
      className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1 [scrollbar-gutter:stable]"
    >
      {sections.map((section, index) => {
        const Icon = section.icon;
        return (
          <Fragment key={section.id}>
            {index > 0 && <Separator />}
            <section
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
              <div className="flex flex-col gap-1.5">
                {section.rows.map((row) => (
                  <TaskRow key={row.id} row={row} />
                ))}
              </div>
            </section>
          </Fragment>
        );
      })}
    </div>
  );
}
