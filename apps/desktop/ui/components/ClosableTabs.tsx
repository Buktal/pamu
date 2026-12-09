/**
 * Keyboard-navigable closable tab strip built on CLI-owned `@/components/ui/tabs`.
 * Unifies Base UI roving-focus `TabsTrigger` with a non-nested sibling close `<Button>` and
 * DESIGN.md `bg-selected` / `bg-surface-hover` tab-chip styling across terminal and file tab bars.
 */

import { X } from "lucide-react";
import type * as React from "react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { Button } from "./Button";

export interface ClosableTabsProps {
  value: string | null;
  onValueChange: (value: string) => void;
  ariaLabel: string;
  children?: React.ReactNode;
  className?: string;
  listClassName?: string;
}

export interface ClosableTabItemProps {
  value: string;
  selected: boolean;
  title?: string;
  tabTestId?: string;
  closeTestId?: string;
  closeAriaLabel: string;
  onClose: () => void;
  children?: React.ReactNode;
  className?: string;
}

// Renders a controlled Base UI Tabs strip configured for compact horizontal closable tab chips.
export function ClosableTabs({
  value,
  onValueChange,
  ariaLabel,
  children,
  className,
  listClassName,
}: ClosableTabsProps) {
  return (
    <Tabs
      value={value ?? ""}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string" && nextValue.length > 0) {
          onValueChange(nextValue);
        }
      }}
      className={cn("min-w-0 gap-0", className)}
    >
      <TabsList
        variant="line"
        aria-label={ariaLabel}
        className={cn(
          "flex h-auto min-w-0 items-center justify-start gap-1 rounded-none bg-transparent p-0 group-data-horizontal/tabs:h-auto",
          listClassName,
        )}
      >
        {children}
      </TabsList>
    </Tabs>
  );
}

// Renders one keyboard-navigable tab trigger alongside a sibling close button without nesting interactive elements.
export function ClosableTabItem({
  value,
  selected,
  title,
  tabTestId,
  closeTestId,
  closeAriaLabel,
  onClose,
  children,
  className,
}: ClosableTabItemProps) {
  return (
    <div
      className={cn(
        "group flex h-7 shrink-0 items-center rounded-md pr-1 text-ui-sm transition-colors",
        selected
          ? "bg-selected font-medium text-foreground"
          : "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
        className,
      )}
    >
      <TabsTrigger
        value={value}
        title={title}
        data-testid={tabTestId}
        className="h-full min-w-0 flex-1 cursor-pointer justify-start gap-1.5 rounded-l-md rounded-r-none border-0 bg-transparent px-0 pl-2 pr-1 text-left text-ui-sm font-medium text-inherit shadow-none after:hidden hover:text-inherit focus-visible:ring-1 focus-visible:ring-ring data-active:bg-transparent data-active:text-foreground data-active:shadow-none"
      >
        {children}
      </TabsTrigger>
      <Button
        type="button"
        variant="ghost"
        size="icon-xs"
        data-testid={closeTestId}
        aria-label={closeAriaLabel}
        onClick={onClose}
        className="size-4 shrink-0 rounded-sm text-subtle-foreground hover:text-foreground"
      >
        <X />
      </Button>
    </div>
  );
}
