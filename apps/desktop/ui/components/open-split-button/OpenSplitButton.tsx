/**
 * Connected split action button pairing a primary action trigger with a dropdown chevron menu.
 * Built over shared `Button` and `AppDropdownMenuContent` wrappers so cards and headers share
 * one consistent `Open ⌄` interaction without nested borders or raw `<button>` tags.
 */
import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface OpenSplitButtonMenuItem {
  id: string;
  label: string;
  icon?: ReactNode;
  disabled?: boolean;
  separatorBefore?: boolean;
  testId?: string;
  onSelect: () => void;
}

export interface OpenSplitButtonProps {
  label: string;
  items: readonly OpenSplitButtonMenuItem[];
  primaryAction?: () => void;
  primaryDisabled?: boolean;
  size?: "xs" | "sm" | "default";
  stopPropagation?: boolean;
  menuTriggerAriaLabel?: string;
  testId?: string;
  className?: string;
}

const SIZE_CLASSES = {
  xs: {
    container: "h-6 rounded-md",
    primary: "h-full min-h-0 rounded-none rounded-l-md px-2 text-sm",
    chevron: "h-full w-5 min-h-0 rounded-none rounded-r-md px-0",
    divider: "h-3",
    icon: "size-3",
  },
  sm: {
    container: "h-6.5 rounded-md",
    primary: "h-full min-h-0 rounded-none rounded-l-md px-2.5 text-sm",
    chevron: "h-full w-6 min-h-0 rounded-none rounded-r-md px-0",
    divider: "h-3.5",
    icon: "size-3.5",
  },
  default: {
    container: "h-7 rounded-md",
    primary: "h-full min-h-0 rounded-none rounded-l-md px-2.5 text-base",
    chevron: "h-full w-6 min-h-0 rounded-none rounded-r-md px-0",
    divider: "h-3.5",
    icon: "size-3.5",
  },
} as const;

// Renders a hairline-framed split button with a primary action and trailing chevron dropdown menu.
export function OpenSplitButton({
  label,
  items,
  primaryAction,
  primaryDisabled = false,
  size = "sm",
  stopPropagation = false,
  menuTriggerAriaLabel,
  testId,
  className,
}: OpenSplitButtonProps) {
  const styles = SIZE_CLASSES[size];
  const hasEnabledItem = items.some((item) => !item.disabled);
  const firstEnabledItem = items.find((item) => !item.disabled) ?? null;
  const resolvedPrimaryDisabled =
    primaryDisabled || (!primaryAction && firstEnabledItem === null);

  const handlePrimaryClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (stopPropagation) event.stopPropagation();
    if (primaryAction) {
      primaryAction();
      return;
    }
    firstEnabledItem?.onSelect();
  };

  return (
    <div
      data-testid={testId}
      className={cn(
        "inline-flex shrink-0 items-center overflow-hidden border border-border bg-transparent text-foreground",
        styles.container,
        className,
      )}
    >
      <Button
        type="button"
        variant="ghost"
        size={size}
        disabled={resolvedPrimaryDisabled}
        data-testid={testId ? `${testId}-primary` : undefined}
        onClick={handlePrimaryClick}
        onPointerDown={
          stopPropagation ? (event) => event.stopPropagation() : undefined
        }
        className={cn(
          "border-0 font-medium text-foreground hover:bg-hover focus-visible:ring-inset",
          styles.primary,
        )}
      >
        {label}
      </Button>
      <span
        aria-hidden="true"
        className={cn("w-px shrink-0 bg-border/80", styles.divider)}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          disabled={!hasEnabledItem}
          render={
            <Button
              type="button"
              variant="ghost"
              size={size}
              disabled={!hasEnabledItem}
              aria-label={menuTriggerAriaLabel ?? label}
              data-testid={testId ? `${testId}-menu` : undefined}
              onClick={
                stopPropagation ? (event) => event.stopPropagation() : undefined
              }
              onPointerDown={
                stopPropagation ? (event) => event.stopPropagation() : undefined
              }
              className={cn(
                "border-0 text-muted-foreground hover:bg-hover hover:text-foreground focus-visible:ring-inset",
                styles.chevron,
              )}
            />
          }
        >
          <ChevronDown className={styles.icon} />
        </DropdownMenuTrigger>
        <AppDropdownMenuContent align="end">
          {items.map((item) => (
            <Fragment key={item.id}>
              {item.separatorBefore && <DropdownMenuSeparator />}
              <AppDropdownMenuItem
                disabled={item.disabled}
                data-testid={item.testId}
                onClick={(event) => {
                  if (stopPropagation) event.stopPropagation();
                  item.onSelect();
                }}
              >
                {item.icon}
                <span>{item.label}</span>
              </AppDropdownMenuItem>
            </Fragment>
          ))}
        </AppDropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
