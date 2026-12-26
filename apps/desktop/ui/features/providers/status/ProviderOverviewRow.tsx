/**
 * Shared 2-column horizontal overview row aligned to Pamu's `px-4 py-3` SettingsCard rails:
 * title and state/details on the left column, right-aligned control or action on the right.
 */

import { cn } from "cn";
import type { ReactNode } from "react";
import { AppSpinner } from "@/components/Spinner";

export interface ProviderOverviewRowProps {
  label: ReactNode;
  testId?: string;
  action?: ReactNode;
  align?: "center" | "start";
  children: ReactNode;
}

// Renders one `label + state/details | action` row aligned to the 16px horizontal card rails.
export function ProviderOverviewRow({
  label,
  testId,
  action,
  align = "center",
  children,
}: ProviderOverviewRowProps) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex flex-wrap justify-between gap-x-4 gap-y-2 px-4 py-3",
        align === "start" ? "items-start" : "items-center",
      )}
    >
      <div className="flex min-w-0 flex-1 basis-56 flex-col gap-1">
        <div className="text-base font-medium text-foreground">{label}</div>
        {children}
      </div>
      {action ? (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {action}
        </div>
      ) : null}
    </div>
  );
}

export interface ProviderStateTextProps {
  dotClass: string;
  spinning?: boolean;
  testId?: string;
  children: ReactNode;
}

// Renders a semantic status dot (or spinner) followed by secondary status text.
export function ProviderStateText({
  dotClass,
  spinning = false,
  testId,
  children,
}: ProviderStateTextProps) {
  return (
    <span
      data-testid={testId}
      className="flex min-h-5 min-w-0 items-center gap-2 text-sm text-subtle-foreground"
    >
      {spinning ? (
        <AppSpinner className="size-3 shrink-0" />
      ) : (
        <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      )}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
