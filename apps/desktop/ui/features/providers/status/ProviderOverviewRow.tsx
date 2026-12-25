/**
 * Shared one-line overview row grammar for the agent detail summary card:
 * a short muted label column, a state headline with optional follow-up lines, and a right action slot.
 */

import { cn } from "cn";
import type { ReactNode } from "react";
import { AppSpinner } from "@/components/Spinner";

export interface ProviderOverviewRowProps {
  label: ReactNode;
  testId?: string;
  action?: ReactNode;
  children: ReactNode;
}

// Renders one aligned `label | content | action` summary row that wraps gracefully on narrow panes.
export function ProviderOverviewRow({
  label,
  testId,
  action,
  children,
}: ProviderOverviewRowProps) {
  return (
    <div
      data-testid={testId}
      className="flex flex-wrap items-start gap-x-3 gap-y-2 px-4 py-3 @lg:grid @lg:grid-cols-[4.5rem_minmax(0,1fr)_auto]"
    >
      <span className="flex min-h-6 shrink-0 items-center text-sm text-muted-foreground">
        {label}
      </span>
      <div className="flex min-w-0 flex-1 basis-48 flex-col gap-2">
        {children}
      </div>
      {action ? (
        <div className="flex min-h-6 shrink-0 flex-wrap items-center gap-1.5">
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

// Renders a semantic status dot (or spinner) followed by a single-line state headline.
export function ProviderStateText({
  dotClass,
  spinning = false,
  testId,
  children,
}: ProviderStateTextProps) {
  return (
    <span
      data-testid={testId}
      className="flex min-h-6 min-w-0 items-center gap-2 text-base text-foreground"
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
