/**
 * Pamu overlay surface wrappers over CLI-owned Dialog, AlertDialog, Popover, DropdownMenu, and ContextMenu primitives.
 * Centralizes DESIGN.md popover/dialog border, radius, and typography contracts (`border-border bg-popover ring-0`)
 * so feature overlays do not duplicate surface overrides.
 */

import { cn } from "cn";
import * as React from "react";
import { AlertDialogContent as UiAlertDialogContent } from "@/components/ui/alert-dialog";
import { ContextMenuContent as UiContextMenuContent } from "@/components/ui/context-menu";
import {
  DialogContent as UiDialogContent,
  DialogDescription as UiDialogDescription,
  DialogTitle as UiDialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenuContent as UiDropdownMenuContent,
  DropdownMenuItem as UiDropdownMenuItem,
  DropdownMenuLabel as UiDropdownMenuLabel,
  DropdownMenuRadioItem as UiDropdownMenuRadioItem,
  DropdownMenuSubContent as UiDropdownMenuSubContent,
  DropdownMenuSubTrigger as UiDropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import { HoverCardContent as UiHoverCardContent } from "@/components/ui/hover-card";
import { PopoverContent as UiPopoverContent } from "@/components/ui/popover";
import { TooltipContent as UiTooltipContent } from "@/components/ui/tooltip";
import { useModalScope } from "@/state";

// Registers an active modal scope strictly while mounted inside an open Base UI dialog portal.
function OverlayModalScope() {
  const modalScopeId = React.useId();
  useModalScope(`overlay-dialog:${modalScopeId}`, true);
  return null;
}

// Renders a modal DialogContent styled with DESIGN.md dialog radius, border, and popover surface tokens.
export function AppDialogContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiDialogContent>) {
  return (
    <UiDialogContent
      className={cn(
        "rounded-2xl border border-border bg-popover p-5 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    >
      <OverlayModalScope />
      {children}
    </UiDialogContent>
  );
}

// Renders a DialogTitle using Pamu's standard dialog heading scale.
export function AppDialogTitle({
  className,
  ...props
}: React.ComponentProps<typeof UiDialogTitle>) {
  return (
    <UiDialogTitle
      className={cn("text-xl font-semibold text-foreground", className)}
      {...props}
    />
  );
}

// Renders a DialogDescription using Pamu's secondary metadata scale.
export function AppDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof UiDialogDescription>) {
  return (
    <UiDialogDescription
      className={cn("text-sm text-muted-foreground", className)}
      {...props}
    />
  );
}

// Renders an AlertDialogContent styled with DESIGN.md dialog surface tokens.
export function AppAlertDialogContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiAlertDialogContent>) {
  return (
    <UiAlertDialogContent
      className={cn(
        "rounded-2xl border border-border bg-popover p-5 text-base text-popover-foreground ring-0 sm:max-w-lg",
        className,
      )}
      {...props}
    >
      <OverlayModalScope />
      {children}
    </UiAlertDialogContent>
  );
}

// Renders a floating PopoverContent styled with DESIGN.md popover surface and border tokens.
export function AppPopoverContent({
  className,
  ...props
}: React.ComponentProps<typeof UiPopoverContent>) {
  return (
    <UiPopoverContent
      className={cn(
        "rounded-xl border border-border bg-popover text-base text-popover-foreground ring-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a HoverCardContent styled with DESIGN.md popover tokens and 0ms trigger ergonomics.
export function AppHoverCardContent({
  className,
  side = "top",
  sideOffset = 2,
  ...props
}: React.ComponentProps<typeof UiHoverCardContent>) {
  return (
    <UiHoverCardContent
      side={side}
      sideOffset={sideOffset}
      className={cn(
        "w-80 rounded-xl border border-border bg-popover p-3 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a same-theme neutral TooltipContent without an arrow node.
export function AppTooltipContent({
  className,
  sideOffset = 2,
  ...props
}: React.ComponentProps<typeof UiTooltipContent>) {
  return (
    <UiTooltipContent
      sideOffset={sideOffset}
      className={cn(
        "rounded-lg border border-border bg-tooltip px-2.5 py-1 text-sm text-tooltip-foreground shadow-sm [&>[data-side]]:hidden [&_svg]:hidden",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuContent styled with DESIGN.md menu shell radius and border tokens.
export function AppDropdownMenuContent({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuContent>) {
  return (
    <UiDropdownMenuContent
      className={cn(
        "rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground ring-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuLabel scaled to DESIGN.md compact metadata text.
export function AppDropdownMenuLabel({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuLabel>) {
  return (
    <UiDropdownMenuLabel
      className={cn("text-sm font-medium text-muted-foreground", className)}
      {...props}
    />
  );
}

// Renders a DropdownMenuItem scaled to DESIGN.md control text and subtle hover fill.
export function AppDropdownMenuItem({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuItem>) {
  return (
    <UiDropdownMenuItem
      className={cn(
        "min-h-7 rounded-md px-2 py-1 text-base focus:bg-menu-hover focus:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuRadioItem scaled to DESIGN.md control text with accessible aria-checked semantics.
export function AppDropdownMenuRadioItem({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuRadioItem>) {
  return (
    <UiDropdownMenuRadioItem
      className={cn(
        "rounded-md text-base focus:bg-menu-hover focus:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuSubTrigger scaled to DESIGN.md control text and subtle hover fill.
export function AppDropdownMenuSubTrigger({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuSubTrigger>) {
  return (
    <UiDropdownMenuSubTrigger
      className={cn(
        "rounded-md text-base focus:bg-menu-hover focus:text-foreground data-open:bg-menu-hover data-open:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuSubContent styled with DESIGN.md menu shell radius and border tokens.
export function AppDropdownMenuSubContent({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuSubContent>) {
  return (
    <UiDropdownMenuSubContent
      className={cn(
        "rounded-lg border border-border bg-popover p-1 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    />
  );
}

// Renders a ContextMenuContent styled with DESIGN.md menu shell radius and border tokens.
export function AppContextMenuContent({
  className,
  ...props
}: React.ComponentProps<typeof UiContextMenuContent>) {
  return (
    <UiContextMenuContent
      className={cn(
        "rounded-lg border border-border bg-popover p-1 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    />
  );
}

interface StatusCapsuleContextValue {
  openId: string | null;
  setOpenId: (next: string | null) => void;
}

const StatusCapsuleContext =
  React.createContext<StatusCapsuleContextValue | null>(null);

// Coordinates sibling composer-dock status capsules so only one popover stays open at a time.
export function StatusCapsuleGroup({
  children,
}: {
  children: React.ReactNode;
}) {
  const [openId, setOpenId] = React.useState<string | null>(null);
  const value = React.useMemo(() => ({ openId, setOpenId }), [openId]);
  return (
    <StatusCapsuleContext.Provider value={value}>
      {children}
    </StatusCapsuleContext.Provider>
  );
}

// Binds a status capsule popover's open state to the enclosing StatusCapsuleGroup, falling back to local state.
export function useStatusCapsuleOpen(
  capsuleId: string,
): [boolean, (open: boolean) => void] {
  const ctx = React.useContext(StatusCapsuleContext);
  const [localOpen, setLocalOpen] = React.useState(false);

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (ctx) {
        ctx.setOpenId(
          next ? capsuleId : ctx.openId === capsuleId ? null : ctx.openId,
        );
      } else {
        setLocalOpen(next);
      }
    },
    [capsuleId, ctx],
  );

  return [ctx ? ctx.openId === capsuleId : localOpen, setOpen];
}
