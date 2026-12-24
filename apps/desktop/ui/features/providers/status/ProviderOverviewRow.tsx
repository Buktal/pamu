/**
 * Shared one-line overview row grammar for the agent detail summary card:
 * a short muted label column, a state headline with optional follow-up lines, and a right action slot.
 */

import { cn } from "cn";
import type { ReactNode } from "react";
import { Spinner } from "@/components/ui/spinner";

export interface ProviderOverviewRowProps {
  label: ReactNode;
  testId?: string;
  action?: ReactNode;
  children: ReactNode;
}

// Renders one aligned `label | content | action` summary row.
export function ProviderOverviewRow({
  label,
  testId,
  action,
  children,
}: ProviderOverviewRowProps) {
  return (
    <div
      data-testid={testId}
      className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-start gap-3 px-4 py-3"
    >
      <span className="flex min-h-6 items-center text-sm text-muted-foreground">
        {label}
      </span>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
      <div className="flex min-h-6 shrink-0 items-center gap-1.5">{action}</div>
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
        <Spinner className="size-3 shrink-0" />
      ) : (
        <span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
      )}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  );
}
