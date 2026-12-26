/**
 * Single-selection segmented control composition built on CLI-owned `@/components/ui/toggle-group`.
 * Encapsulates Base UI's array-value ToggleGroup contract and DESIGN.md `bg-surface` / `bg-selected` styling
 * so callers pass a plain scalar value and option list with roving keyboard navigation out of the box.
 */

import { cn } from "cn";
import type * as React from "react";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";

export interface SegmentedControlOption<T extends string> {
  value: T;
  label: React.ReactNode;
  ariaLabel?: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  disabled?: boolean;
  testId?: string;
}

export interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: readonly SegmentedControlOption<T>[];
  ariaLabel: string;
  size?: "xs" | "sm";
  variant?: "default" | "recessed" | "pill";
  fullWidth?: boolean;
  testId?: string;
  className?: string;
}

// Renders a keyboard-navigable single-select segmented toggle group with DESIGN.md neutral selected tokens.
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  ariaLabel,
  size = "sm",
  variant = "default",
  fullWidth = false,
  testId,
  className,
}: SegmentedControlProps<T>) {
  const isPill = variant === "pill";
  const isRecessed = variant === "recessed";

  return (
    <ToggleGroup
      value={[value]}
      onValueChange={(next) => {
        const selected = next[0];
        if (typeof selected === "string" && selected !== value) {
          onValueChange(selected as T);
        }
      }}
      aria-label={ariaLabel}
      data-testid={testId}
      spacing={isPill ? 1 : 0}
      className={cn(
        isPill
          ? "inline-flex h-7 items-center gap-0.5 rounded-full bg-surface p-0.5"
          : isRecessed
            ? "inline-flex items-center gap-0.5 rounded-lg bg-surface p-0.5"
            : "inline-flex items-center rounded-lg border border-border-subtle bg-surface p-0.5",
        fullWidth && "flex w-full",
        className,
      )}
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          aria-label={option.ariaLabel}
          data-testid={option.testId}
          className={cn(
            isPill
              ? "inline-flex h-6 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-transparent hover:text-foreground aria-pressed:bg-background data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-none [&_svg:not([class*='size-'])]:size-3.5"
              : isRecessed
                ? cn(
                    "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium text-muted-foreground transition-colors hover:text-foreground data-pressed:bg-background data-pressed:text-foreground data-pressed:shadow-xs dark:data-pressed:bg-selected",
                    size === "xs"
                      ? "h-6 px-2.5 text-xs [&_svg:not([class*='size-'])]:size-3"
                      : "h-7 px-2.5 text-sm [&_svg:not([class*='size-'])]:size-3.5",
                  )
                : cn(
                    "inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-md font-medium text-muted-foreground transition-colors hover:text-foreground data-pressed:bg-selected data-pressed:text-foreground [&_svg:not([class*='size-'])]:size-3.5",
                    size === "xs" ? "h-6 px-2 text-sm" : "h-7 px-2.5 text-sm",
                  ),
            fullWidth && "min-w-0 flex-1",
          )}
        >
          {option.icon}
          <span className="truncate">{option.label}</span>
          {option.badge}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}

export interface MultiSelectToggleOption<T extends string> {
  value: T;
  label: React.ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  testId?: string;
}

export interface MultiSelectToggleGroupProps<T extends string> {
  values: readonly T[];
  onValuesChange: (values: T[]) => void;
  options: readonly MultiSelectToggleOption<T>[];
  ariaLabel: string;
  testId?: string;
  className?: string;
}

// Renders a keyboard-navigable multi-select toggle group wrapping Base UI ToggleGroup with DESIGN.md semantic tokens.
export function MultiSelectToggleGroup<T extends string>({
  values,
  onValuesChange,
  options,
  ariaLabel,
  testId,
  className,
}: MultiSelectToggleGroupProps<T>) {
  return (
    <ToggleGroup
      multiple
      value={[...values]}
      onValueChange={(next) => {
        onValuesChange(next as T[]);
      }}
      aria-label={ariaLabel}
      data-testid={testId}
      spacing={1}
      className={cn("flex flex-wrap items-center gap-1.5", className)}
    >
      {options.map((option) => (
        <ToggleGroupItem
          key={option.value}
          value={option.value}
          disabled={option.disabled}
          aria-label={option.ariaLabel}
          data-testid={option.testId}
          className="inline-flex h-8 min-w-8 cursor-pointer items-center justify-center rounded-lg border border-border bg-input px-2 text-sm font-medium text-muted-foreground transition-colors hover:border-border-hover hover:text-foreground data-pressed:border-border-hover data-pressed:bg-selected data-pressed:text-foreground"
        >
          {option.label}
        </ToggleGroupItem>
      ))}
    </ToggleGroup>
  );
}
