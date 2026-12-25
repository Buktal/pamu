/**
 * Shared settings & management layout primitives (`max-w-4xl` = 896px container, 24–30px page title,
 * `bg-card border-border` section cards, `px-4 py-3` horizontal setting rows with 192px/280px control columns).
 * Lives in `ui/components/` so `settings`, `usage`, `providers`, and `extensions` share one visual grammar
 * with zero cross-feature imports.
 */

import { cn } from "cn";
import type { ReactNode } from "react";

export interface SettingsPageContainerProps {
  children: ReactNode;
  className?: string;
  testId?: string;
}

// Centered `max-w-4xl` (896px) settings/management column with uniform vertical rhythm.
export function SettingsPageContainer({
  children,
  className,
  testId,
}: SettingsPageContainerProps) {
  return (
    <div
      data-testid={testId}
      className={cn("mx-auto flex w-full max-w-4xl flex-col gap-6", className)}
    >
      {children}
    </div>
  );
}

export interface SettingsPageHeaderProps {
  title: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}

// Unified settings page header with `text-2xl lg:text-3xl font-semibold` title and muted description.
export function SettingsPageHeader({
  title,
  description,
  actions,
  className,
}: SettingsPageHeaderProps) {
  return (
    <header
      className={cn(
        "flex flex-wrap items-start justify-between gap-4",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <h1 className="text-2xl font-semibold tracking-tight text-foreground lg:text-3xl">
          {title}
        </h1>
        {description && (
          <p className="m-0 text-base text-pretty text-muted-foreground">
            {description}
          </p>
        )}
      </div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {actions}
        </div>
      )}
    </header>
  );
}

export interface SettingsCardProps {
  children: ReactNode;
  divided?: boolean;
  className?: string;
  testId?: string;
}

// Unified `bg-card border-border rounded-xl` container for grouped settings rows and management lists.
export function SettingsCard({
  children,
  divided = true,
  className,
  testId,
}: SettingsCardProps) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex flex-col overflow-hidden rounded-xl border border-border bg-card",
        divided && "divide-y divide-border",
        className,
      )}
    >
      {children}
    </div>
  );
}

export interface SettingsRowProps {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  /** Right control column width: `default` (192px) or `wide` (280px). */
  controlWidth?: "default" | "wide" | "auto";
  highlighted?: boolean;
  className?: string;
  testId?: string;
}

// Returns true when a non-empty settings search query matches any row keyword term.
export function matchesSettingsRowSearch(
  query: string,
  terms: readonly string[],
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return false;
  return terms.some((term) => term.toLowerCase().includes(normalized));
}

// Responsive `px-4 py-3` setting row with deterministic 2-column grid alignment on `sm+`.
export function SettingsRow({
  label,
  description,
  control,
  controlWidth = "default",
  highlighted = false,
  className,
  testId,
}: SettingsRowProps) {
  return (
    <div
      data-testid={testId}
      data-highlighted={highlighted ? "true" : undefined}
      className={cn(
        "px-4 py-3 transition-colors",
        highlighted && "bg-selected",
        className,
      )}
    >
      <div
        className={cn(
          "grid items-center gap-4",
          controlWidth === "wide"
            ? "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_280px]"
            : controlWidth === "default"
              ? "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_192px]"
              : "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto]",
        )}
      >
        <div className="min-w-0">
          <div className="text-base font-medium text-foreground">{label}</div>
          {description && (
            <div className="mt-1 text-sm leading-normal text-pretty text-muted-foreground">
              {description}
            </div>
          )}
        </div>

        <div className="flex w-full flex-nowrap items-center justify-end gap-2">
          {control}
        </div>
      </div>
    </div>
  );
}
