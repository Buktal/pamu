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
          <p className="m-0 text-sm text-muted-foreground">{description}</p>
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

export interface SettingsSectionGroupProps {
  title?: ReactNode;
  description?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

// Groups one or more cards under an optional section heading and description.
export function SettingsSectionGroup({
  title,
  description,
  actions,
  children,
  className,
}: SettingsSectionGroupProps) {
  return (
    <section className={cn("flex flex-col gap-2.5", className)}>
      {(title || description || actions) && (
        <div className="flex flex-wrap items-end justify-between gap-3 px-0.5">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            {title && (
              <h2 className="text-base font-semibold text-foreground">
                {title}
              </h2>
            )}
            {description && (
              <p className="m-0 text-xs text-muted-foreground">{description}</p>
            )}
          </div>
          {actions && (
            <div className="flex shrink-0 items-center gap-2">{actions}</div>
          )}
        </div>
      )}
      {children}
    </section>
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
        "flex flex-col rounded-xl border border-border bg-card",
        divided && "divide-y divide-border-subtle",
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

// Responsive `px-4 py-3` setting row with a standardized right-aligned control slot.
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
        "flex flex-wrap items-center justify-between gap-x-6 gap-y-2.5 px-4 py-3 transition-colors",
        highlighted && "bg-selected",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-sm font-medium text-foreground">{label}</div>
        {description && (
          <div className="text-xs leading-relaxed text-muted-foreground">
            {description}
          </div>
        )}
      </div>

      <div
        className={cn(
          "flex shrink-0 items-center justify-end gap-2",
          controlWidth === "default" && "w-full sm:w-48",
          controlWidth === "wide" && "w-full sm:w-[280px]",
        )}
      >
        {control}
      </div>
    </div>
  );
}
