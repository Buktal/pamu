/**
 * Keyboard-navigable closable tab strip built on CLI-owned `@/components/ui/tabs`.
 * Unifies Base UI roving-focus `TabsTrigger` with a non-nested sibling close `<Button>` and
 * DESIGN.md `bg-selected` / `bg-surface-hover` tab-chip styling across terminal and file tab bars.
 */

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cn } from "cn";
import { X } from "lucide-react";
import type * as React from "react";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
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

export interface StaticTabItemProps {
  value: string;
  selected: boolean;
  title?: string;
  tabTestId?: string;
  children?: React.ReactNode;
  className?: string;
}

// Renders a permanent non-closable tab trigger directly over Base UI Tab with clean semantic highlight tokens.
export function StaticTabItem({
  value,
  selected,
  title,
  tabTestId,
  children,
  className,
}: StaticTabItemProps) {
  return (
    <TabsPrimitive.Tab
      value={value}
      title={title}
      data-slot="tabs-trigger"
      data-testid={tabTestId}
      className={cn(
        "relative inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-lg border-0 px-2.5 text-base font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        selected
          ? "bg-selected text-foreground shadow-xs"
          : "bg-transparent text-subtle-foreground hover:bg-hover hover:text-foreground",
        className,
      )}
    >
      {children}
    </TabsPrimitive.Tab>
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
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        "group relative flex h-7 min-w-20 shrink items-center overflow-hidden rounded-lg text-base transition-colors",
        selected
          ? "bg-selected font-medium text-foreground shadow-xs"
          : "text-subtle-foreground hover:bg-hover hover:text-foreground",
        className,
      )}
    >
      <TabsTrigger
        value={value}
        title={title}
        data-testid={tabTestId}
        className={cn(
          "h-full min-w-0 flex-1 cursor-pointer justify-start gap-1.5 overflow-hidden rounded-lg border-0 bg-transparent pr-1 pl-2 text-left text-base font-medium text-inherit shadow-none after:hidden hover:text-inherit focus-visible:ring-1 focus-visible:ring-ring data-active:bg-transparent data-active:text-foreground data-active:shadow-none",
          selected ? "pamu-tab-fade-mask" : "pamu-tab-fade-mask-hover",
        )}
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
        className={cn(
          "mr-1 size-5 shrink-0 rounded-md text-subtle-foreground hover:bg-surface-hover hover:text-foreground",
          !selected &&
            "pointer-events-none opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100",
        )}
      >
        <X className="size-3" />
      </Button>
    </div>
  );
}
