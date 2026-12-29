/**
 * Pamu overlay surface wrappers over CLI-owned Dialog, AlertDialog, Popover, HoverCard, Tooltip,
 * DropdownMenu, and ContextMenu primitives. Centralizes DESIGN.md popover/dialog border, radius,
 * and typography contracts (`border-border bg-popover ring-0`) so feature overlays do not duplicate surface overrides.
 */

import { AlertDialog as AlertDialogPrimitive } from "@base-ui/react/alert-dialog";
import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { Popover as PopoverPrimitive } from "@base-ui/react/popover";
import { cn } from "cn";
import { X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { FloatingOverlayScope } from "@/components/floating-overlay";
import {
  ContextMenuContent as UiContextMenuContent,
  ContextMenuItem as UiContextMenuItem,
  ContextMenuSubContent as UiContextMenuSubContent,
  ContextMenuSubTrigger as UiContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DialogDescription as UiDialogDescription,
  DialogFooter as UiDialogFooter,
  DialogTitle as UiDialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenuContent as UiDropdownMenuContent,
  DropdownMenuItem as UiDropdownMenuItem,
  DropdownMenuRadioItem as UiDropdownMenuRadioItem,
  DropdownMenuSubContent as UiDropdownMenuSubContent,
  DropdownMenuSubTrigger as UiDropdownMenuSubTrigger,
} from "@/components/ui/dropdown-menu";
import {
  HoverCard,
  HoverCardTrigger,
  HoverCardContent as UiHoverCardContent,
} from "@/components/ui/hover-card";
import {
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
  TooltipContent as UiTooltipContent,
} from "@/components/ui/tooltip";
import { useModalScope } from "@/state";
import { Button } from "./Button";
import { ShortcutKbd } from "./FormField";

export {
  HoverCard,
  HoverCardTrigger,
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
};

// Registers an active modal scope strictly while mounted inside an open Base UI dialog portal.
function OverlayModalScope() {
  const modalScopeId = React.useId();
  useModalScope(`overlay-dialog:${modalScopeId}`, true);
  return null;
}

export type AppDialogContentProps = DialogPrimitive.Popup.Props & {
  showCloseButton?: boolean;
  closeLabel?: string;
};

// Renders the localized top-right close button inside AppDialogContent without adding hooks to the outer wrapper.
function AppDialogCloseButton({ closeLabel }: { closeLabel?: string }) {
  const { t } = useTranslation();
  const label = closeLabel ?? t("common.close");
  return (
    <DialogPrimitive.Close
      data-slot="dialog-close"
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label={label}
          className="absolute top-3.5 right-3.5 text-muted-foreground"
        />
      }
    >
      <X />
    </DialogPrimitive.Close>
  );
}

// Renders a modal DialogContent over Base UI Dialog without full-viewport backdrop blur.
export function AppDialogContent({
  className,
  children,
  showCloseButton = true,
  closeLabel,
  ...props
}: AppDialogContentProps) {
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop
        data-slot="dialog-overlay"
        className="fixed inset-0 isolate z-50 bg-overlay-scrim duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
      />
      <DialogPrimitive.Popup
        data-slot="dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 grid w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border border-border bg-popover p-5 text-base text-popover-foreground shadow-md ring-0 duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        {...props}
      >
        <OverlayModalScope />
        {children}
        {showCloseButton && <AppDialogCloseButton closeLabel={closeLabel} />}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

export type AppDialogHeaderProps = React.ComponentProps<"div"> & {
  /** Renders a hairline-separated header flush inside `p-0` dialogs with close-button clearance. */
  flush?: boolean;
};

// Renders a DialogHeader with right clearance for the top-right close button.
export function AppDialogHeader({
  className,
  flush = false,
  ...props
}: AppDialogHeaderProps) {
  return (
    <div
      data-slot="dialog-header"
      className={cn(
        "flex flex-col gap-2",
        flush ? "border-b border-border px-5 pt-4 pb-3.5 pr-12" : "pr-8",
        className,
      )}
      {...props}
    />
  );
}

// Renders a scrollable DialogBody region aligned inside bounded flex dialog shells.
export function AppDialogBody({
  className,
  ...props
}: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="dialog-body"
      className={cn(
        "min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]",
        className,
      )}
      {...props}
    />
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

// Renders a DialogDescription using Pamu's secondary metadata scale with balanced wrapping.
export function AppDialogDescription({
  className,
  ...props
}: React.ComponentProps<typeof UiDialogDescription>) {
  return (
    <UiDialogDescription
      className={cn("text-sm text-pretty text-muted-foreground", className)}
      {...props}
    />
  );
}

export type AppDialogFooterProps = React.ComponentProps<
  typeof UiDialogFooter
> & {
  /** Applies negative horizontal/bottom bleed inside `p-5` dialogs; pass `false` for `p-0` shells. */
  flush?: boolean;
};

// Renders a unified DialogFooter strip compatible with both `p-5` (flush=true) and `p-0` (flush=false) shells.
export function AppDialogFooter({
  className,
  flush = true,
  ...props
}: AppDialogFooterProps) {
  return (
    <UiDialogFooter
      className={cn(
        flush ? "-mx-5 -mb-5" : "mx-0 mb-0",
        "rounded-b-xl border-t border-border-subtle bg-transparent px-5 py-3.5",
        className,
      )}
      {...props}
    />
  );
}

// Renders an AlertDialogContent over Base UI AlertDialog without full-viewport backdrop blur.
export function AppAlertDialogContent({
  className,
  children,
  ...props
}: AlertDialogPrimitive.Popup.Props) {
  return (
    <AlertDialogPrimitive.Portal>
      <AlertDialogPrimitive.Backdrop
        data-slot="alert-dialog-overlay"
        className="fixed inset-0 isolate z-50 bg-overlay-scrim duration-100 data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0"
      />
      <AlertDialogPrimitive.Popup
        data-slot="alert-dialog-content"
        className={cn(
          "fixed top-1/2 left-1/2 z-50 flex max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-hidden rounded-xl border border-border bg-popover p-5 text-base text-popover-foreground shadow-md ring-0 duration-100 outline-none data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
          className,
        )}
        {...props}
      >
        <OverlayModalScope />
        {children}
      </AlertDialogPrimitive.Popup>
    </AlertDialogPrimitive.Portal>
  );
}

export type AppPopoverContentProps = PopoverPrimitive.Popup.Props &
  Pick<
    PopoverPrimitive.Positioner.Props,
    "align" | "alignOffset" | "anchor" | "side" | "sideOffset"
  >;

// Renders a floating PopoverContent styled with DESIGN.md popover surface and border tokens, with optional external anchor support.
export function AppPopoverContent({
  className,
  children,
  anchor,
  align = "center",
  alignOffset = 0,
  side = "bottom",
  sideOffset = 4,
  ...props
}: AppPopoverContentProps) {
  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Positioner
        anchor={anchor}
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        className="isolate z-50"
      >
        <PopoverPrimitive.Popup
          data-slot="popover-content"
          className={cn(
            "z-50 flex w-72 origin-(--transform-origin) flex-col gap-2.5 rounded-xl border border-border bg-popover p-2.5 text-base text-popover-foreground shadow-md ring-0 outline-hidden duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=inline-end]:slide-in-from-left-2 data-[side=inline-start]:slide-in-from-right-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95",
            className,
          )}
          {...props}
        >
          <FloatingOverlayScope />
          {children}
        </PopoverPrimitive.Popup>
      </PopoverPrimitive.Positioner>
    </PopoverPrimitive.Portal>
  );
}

// Renders a HoverCardContent styled with DESIGN.md popover tokens and 0ms trigger ergonomics.
export function AppHoverCardContent({
  className,
  children,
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
    >
      <FloatingOverlayScope />
      {children}
    </UiHoverCardContent>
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
        "gap-2 rounded-lg border border-border bg-tooltip px-2.5 py-1 text-sm text-tooltip-foreground shadow-sm has-data-[slot=kbd]:pr-1 [&>[data-side]]:hidden [&_svg]:hidden",
        className,
      )}
      {...props}
    />
  );
}

// Consistent tooltip label paired with a flat keyboard shortcut keycap pill.
export function ShortcutTooltipContent({
  label,
  shortcut,
  isMac,
}: {
  label: string;
  shortcut: string;
  isMac: boolean;
}) {
  return (
    <>
      <span className="text-sm font-medium text-tooltip-foreground">
        {label}
      </span>
      <ShortcutKbd
        className={cn(
          "h-5 shrink-0 px-1.5 text-xs font-medium",
          isMac ? "font-sans tracking-normal" : "font-mono",
        )}
      >
        {shortcut}
      </ShortcutKbd>
    </>
  );
}

// Renders a DropdownMenuContent styled with DESIGN.md menu shell radius, width bounds, and border tokens.
export function AppDropdownMenuContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuContent>) {
  return (
    <UiDropdownMenuContent
      className={cn(
        "w-max min-w-44 max-w-80 rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground ring-0",
        className,
      )}
      {...props}
    >
      <FloatingOverlayScope />
      {children}
    </UiDropdownMenuContent>
  );
}

// Renders a DropdownMenuItem scaled to DESIGN.md single-line control text and subtle hover fill.
export function AppDropdownMenuItem({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuItem>) {
  return (
    <UiDropdownMenuItem
      className={cn(
        "min-h-7 rounded-md px-2 py-1 text-base whitespace-nowrap focus:bg-menu-hover focus:text-foreground",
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

// Renders a DropdownMenuSubTrigger scaled to DESIGN.md single-line control text and subtle hover fill.
export function AppDropdownMenuSubTrigger({
  className,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuSubTrigger>) {
  return (
    <UiDropdownMenuSubTrigger
      className={cn(
        "rounded-md text-base whitespace-nowrap focus:bg-menu-hover focus:text-foreground data-open:bg-menu-hover data-open:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a DropdownMenuSubContent styled with DESIGN.md menu shell radius, surface, and border tokens.
export function AppDropdownMenuSubContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiDropdownMenuSubContent>) {
  return (
    <UiDropdownMenuSubContent
      className={cn(
        "w-max min-w-44 max-w-80 rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    >
      <FloatingOverlayScope />
      {children}
    </UiDropdownMenuSubContent>
  );
}

// Renders a ContextMenuContent styled with DESIGN.md menu shell radius, surface, and border tokens.
export function AppContextMenuContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiContextMenuContent>) {
  return (
    <UiContextMenuContent
      className={cn(
        "w-max min-w-44 max-w-80 rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    >
      <FloatingOverlayScope />
      {children}
    </UiContextMenuContent>
  );
}

// Renders a ContextMenuItem matching AppDropdownMenuItem typography, padding, and hover fill.
export function AppContextMenuItem({
  className,
  ...props
}: React.ComponentProps<typeof UiContextMenuItem>) {
  return (
    <UiContextMenuItem
      className={cn(
        "min-h-7 rounded-md px-2 py-1 text-base whitespace-nowrap focus:bg-menu-hover focus:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a ContextMenuSubTrigger matching AppDropdownMenuSubTrigger typography and hover fill.
export function AppContextMenuSubTrigger({
  className,
  ...props
}: React.ComponentProps<typeof UiContextMenuSubTrigger>) {
  return (
    <UiContextMenuSubTrigger
      className={cn(
        "rounded-md text-base whitespace-nowrap focus:bg-menu-hover focus:text-foreground data-open:bg-menu-hover data-open:text-foreground",
        className,
      )}
      {...props}
    />
  );
}

// Renders a ContextMenuSubContent matching AppDropdownMenuSubContent shell surface and border tokens.
export function AppContextMenuSubContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiContextMenuSubContent>) {
  return (
    <UiContextMenuSubContent
      className={cn(
        "w-max min-w-44 max-w-80 rounded-lg border border-border bg-menu p-1 text-base text-popover-foreground shadow-md ring-0",
        className,
      )}
      {...props}
    >
      <FloatingOverlayScope />
      {children}
    </UiContextMenuSubContent>
  );
}
