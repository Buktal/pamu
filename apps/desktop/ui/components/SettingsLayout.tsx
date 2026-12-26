/**
 * Shared settings & management layout primitives (`max-w-4xl` = 896px container, 24–30px page title,
 * `bg-card border-border` section cards, `px-4 py-3` horizontal setting rows with 192px/280px control columns).
 * Lives in `ui/components/` so `settings`, `usage`, `providers`, and `extensions` share one visual grammar
 * with zero cross-feature imports.
 */

import { cn } from "cn";
import { Check, Copy, FolderOpen } from "lucide-react";
import { type ReactNode, useId } from "react";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { useCopyFeedback } from "@/lib/clipboard";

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

// Unified settings page header with `text-2xl lg:text-3xl font-semibold` title and optional description/actions.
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
          <p className="m-0 text-base text-pretty text-subtle-foreground">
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
  title?: ReactNode;
  tone?: "default" | "destructive";
  divided?: boolean;
  className?: string;
  testId?: string;
}

// Unified `bg-card border-border rounded-xl` container for grouped settings rows and management lists.
export function SettingsCard({
  children,
  title,
  tone = "default",
  divided = true,
  className,
  testId,
}: SettingsCardProps) {
  const headingId = useId();
  const isDestructive = tone === "destructive";
  const dividerClass = divided
    ? isDestructive
      ? "divide-y divide-destructive/15"
      : "divide-y divide-border"
    : undefined;
  const cardClass = cn(
    "flex flex-col overflow-hidden rounded-xl border bg-card",
    isDestructive ? "border-destructive/30" : "border-border",
    !title && dividerClass,
    className,
  );

  if (!title) {
    return (
      <div data-testid={testId} className={cardClass}>
        {children}
      </div>
    );
  }

  return (
    <section aria-labelledby={headingId} className="min-w-0">
      <div data-testid={testId} className={cardClass}>
        <div
          className={cn(
            "border-b bg-surface px-4 py-2.5",
            isDestructive ? "border-destructive/20" : "border-border",
          )}
        >
          <h2
            id={headingId}
            className={cn(
              "text-sm font-medium",
              isDestructive
                ? "text-destructive-surface-foreground"
                : "text-muted-foreground",
            )}
          >
            {title}
          </h2>
        </div>
        <div className={cn("flex flex-col", dividerClass)}>{children}</div>
      </div>
    </section>
  );
}

export interface SettingsRowProps {
  label: ReactNode;
  description?: ReactNode;
  control: ReactNode;
  /** Right control column width: `default` (192px), `wide` (280px), `input` (320px), or `auto`. */
  controlWidth?: "default" | "wide" | "input" | "auto";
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
          controlWidth === "input"
            ? "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_320px]"
            : controlWidth === "wide"
              ? "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_280px]"
              : controlWidth === "default"
                ? "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_192px]"
                : "grid-cols-1 sm:grid-cols-[minmax(0,1fr)_auto]",
        )}
      >
        <div className="min-w-0">
          <div className="text-base font-medium text-foreground">{label}</div>
          {description && (
            <div className="mt-1 text-sm leading-normal text-pretty text-subtle-foreground">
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

export interface SettingsDirectoryRowProps {
  label: ReactNode;
  path: string | null;
  unavailableText?: string;
  copyLabel: string;
  copiedLabel: string;
  openLabel: string;
  disabled?: boolean;
  highlighted?: boolean;
  onOpen: () => void;
  testId?: string;
  pathTestId?: string;
  copyButtonTestId?: string;
  openButtonTestId?: string;
}

// Renders a flat read-only directory path row with a copy-path icon button and open-folder action.
export function SettingsDirectoryRow({
  label,
  path,
  unavailableText,
  copyLabel,
  copiedLabel,
  openLabel,
  disabled = false,
  highlighted = false,
  onOpen,
  testId,
  pathTestId,
  copyButtonTestId,
  openButtonTestId,
}: SettingsDirectoryRowProps) {
  const [copied, copyPath] = useCopyFeedback();
  const resolvedCopyLabel = copied ? copiedLabel : copyLabel;

  return (
    <SettingsRow
      testId={testId}
      label={label}
      controlWidth="auto"
      highlighted={highlighted}
      description={
        <span
          title={path ?? undefined}
          data-testid={pathTestId}
          className="block truncate font-mono text-sm text-subtle-foreground"
        >
          {path ?? unavailableText}
        </span>
      }
      control={
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="icon-lg"
                  data-testid={copyButtonTestId}
                  aria-label={resolvedCopyLabel}
                  disabled={!path}
                  onClick={() => {
                    if (path) void copyPath(path);
                  }}
                />
              }
            >
              {copied ? <Check className="text-success" /> : <Copy />}
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{resolvedCopyLabel}</span>
            </AppTooltipContent>
          </Tooltip>
          <Button
            type="button"
            variant="outline"
            size="lg"
            data-testid={openButtonTestId}
            disabled={disabled || !path}
            onClick={onOpen}
          >
            <FolderOpen data-icon="inline-start" />
            {openLabel}
          </Button>
        </>
      }
    />
  );
}

export interface SettingsResourceGroupHeaderProps {
  title: ReactNode;
  count?: number;
  actions?: ReactNode;
  className?: string;
}

// Renders a grouped resource section heading with tabular count and optional right-aligned actions.
export function SettingsResourceGroupHeader({
  title,
  count,
  actions,
  className,
}: SettingsResourceGroupHeaderProps) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-between gap-3",
        className,
      )}
    >
      <h2 className="flex h-7 items-center gap-1.5 text-base font-medium text-foreground">
        <span>{title}</span>
        {count !== undefined && (
          <span className="text-sm font-normal tabular-nums text-subtle-foreground">
            {count}
          </span>
        )}
      </h2>
      {actions && (
        <div className="flex shrink-0 items-center gap-2">{actions}</div>
      )}
    </div>
  );
}

export interface SettingsDashedEmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  className?: string;
  testId?: string;
}

// Renders a dashed empty-state frame for unpopulated resource groups with an optional action slot.
export function SettingsDashedEmptyState({
  title,
  description,
  action,
  className,
  testId,
}: SettingsDashedEmptyStateProps) {
  return (
    <div
      data-testid={testId}
      className={cn(
        "flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border bg-transparent px-4 py-10 text-center",
        className,
      )}
    >
      <div className="space-y-1">
        <div className="text-base font-medium text-foreground">{title}</div>
        {description && (
          <div className="text-sm text-subtle-foreground">{description}</div>
        )}
      </div>
      {action && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {action}
        </div>
      )}
    </div>
  );
}
