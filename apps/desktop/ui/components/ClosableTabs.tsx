/**
 * Keyboard-navigable closable tab strip built on CLI-owned `@/components/ui/tabs`.
 * Unifies Base UI roving-focus `TabsTrigger` with a non-nested sibling close `<Button>` and
 * DESIGN.md `bg-selected` / `bg-surface-hover` tab-chip styling across terminal and file tab bars.
 */

import { Tabs as TabsPrimitive } from "@base-ui/react/tabs";
import { cn } from "cn";
import { X } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Button } from "./Button";

// Detects whether a tab label element overflows horizontally beyond 1px subpixel rounding.
export function hasHorizontalTextOverflow(
  el: Pick<HTMLElement, "scrollWidth" | "clientWidth"> | null,
): boolean {
  if (!el) return false;
  return el.scrollWidth > el.clientWidth + 1;
}

export interface ClosableTabsProps {
  value: string | null;
  onValueChange: (value: string) => void;
  ariaLabel: string;
  children?: ReactNode;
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
  leading?: ReactNode;
  badge?: ReactNode;
  trailing?: ReactNode;
  contextMenu?: ReactNode;
  dataSidePaneTabId?: string;
  children?: ReactNode;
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
  children?: ReactNode;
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
          ? "bg-selected text-foreground"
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
  leading,
  badge,
  trailing,
  contextMenu,
  dataSidePaneTabId,
  children,
  className,
}: ClosableTabItemProps) {
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const [isOverflowing, setIsOverflowing] = useState(false);

  // Measure initial overflow and re-check whenever the label box resizes or its text content mutates.
  useEffect(() => {
    const el = labelRef.current;
    if (!el) return;
    const updateOverflow = () => {
      setIsOverflowing(hasHorizontalTextOverflow(el));
    };
    updateOverflow();

    const resizeObserver =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(updateOverflow)
        : null;
    resizeObserver?.observe(el);

    const mutationObserver =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(updateOverflow)
        : null;
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      characterData: true,
    });

    return () => {
      resizeObserver?.disconnect();
      mutationObserver?.disconnect();
    };
  }, []);

  const itemNode = (
    <div
      data-side-pane-tab-id={dataSidePaneTabId}
      onAuxClick={(event) => {
        if (event.button !== 1) return;
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      className={cn(
        "group relative flex h-7 min-w-20 shrink items-center overflow-hidden rounded-lg text-base transition-colors",
        selected
          ? "bg-selected font-medium text-foreground"
          : "text-subtle-foreground hover:bg-hover hover:text-foreground",
        className,
      )}
    >
      <TabsTrigger
        value={value}
        title={title}
        data-testid={tabTestId}
        className="h-full min-w-0 flex-1 cursor-pointer justify-start gap-1.5 overflow-hidden rounded-lg border-0 bg-transparent pr-0.5 pl-2 text-left text-base font-medium text-inherit shadow-none after:hidden hover:text-inherit focus-visible:ring-1 focus-visible:ring-ring data-active:bg-transparent data-active:text-foreground data-active:shadow-none"
      >
        {leading}
        {badge}
        <span
          ref={labelRef}
          data-overflow={isOverflowing ? "true" : "false"}
          className="pamu-tab-overflow-mask min-w-0 truncate"
        >
          {children}
        </span>
        {trailing}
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

  if (!contextMenu) return itemNode;
  return (
    <ContextMenu>
      <ContextMenuTrigger render={itemNode} />
      {contextMenu}
    </ContextMenu>
  );
}
