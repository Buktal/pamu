/**
 * Pamu overlay surface wrappers over CLI-owned Dialog, AlertDialog, Popover, HoverCard, Tooltip,
 * DropdownMenu, and ContextMenu primitives. Centralizes DESIGN.md popover/dialog border, radius,
 * and typography contracts (`border-border bg-popover ring-0`) so feature overlays do not duplicate surface overrides.
 */

import { cn } from "cn";
import { X } from "lucide-react";
import * as React from "react";
import { useTranslation } from "react-i18next";
import { FloatingOverlayScope } from "@/components/floating-overlay";
import { ScrollableRegion } from "@/components/scrollable-region";
import { AlertDialogContent as UiAlertDialogContent } from "@/components/ui/alert-dialog";
import {
  ContextMenuContent as UiContextMenuContent,
  ContextMenuItem as UiContextMenuItem,
  ContextMenuSubContent as UiContextMenuSubContent,
  ContextMenuSubTrigger as UiContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  DialogClose,
  DialogOverlay,
  DialogPopup,
  DialogPortal,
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
import { PopoverContent as UiPopoverContent } from "@/components/ui/popover";
import {
  Tooltip,
  TooltipProvider,
  TooltipTrigger,
  TooltipContent as UiTooltipContent,
} from "@/components/ui/tooltip";
import { mergeAriaDescribedBy } from "@/lib/formFieldContext";
import { useModalScope } from "@/state";
import { Button, type ButtonProps } from "./Button";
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

export type AppDialogContentProps = React.ComponentProps<typeof DialogPopup> & {
  showCloseButton?: boolean;
  closeLabel?: string;
};

// Renders the localized top-right close button inside AppDialogContent without adding hooks to the outer wrapper.
function AppDialogCloseButton({ closeLabel }: { closeLabel?: string }) {
  const { t } = useTranslation();
  const label = closeLabel ?? t("common.close");
  return (
    <DialogClose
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
    </DialogClose>
  );
}

// Renders a modal DialogContent over `@/components/ui/dialog` without full-viewport backdrop blur.
export function AppDialogContent({
  className,
  children,
  showCloseButton = true,
  closeLabel,
  ...props
}: AppDialogContentProps) {
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPopup className={className} {...props}>
        <OverlayModalScope />
        {children}
        {showCloseButton && <AppDialogCloseButton closeLabel={closeLabel} />}
      </DialogPopup>
    </DialogPortal>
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
  "aria-label": ariaLabel,
  ...props
}: React.ComponentProps<"div">) {
  const { t } = useTranslation();
  return (
    <ScrollableRegion
      data-slot="dialog-body"
      label={ariaLabel ?? t("common.scrollableDialogBody")}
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

// Renders an AlertDialogContent over `@/components/ui/alert-dialog` without full-viewport backdrop blur.
export function AppAlertDialogContent({
  className,
  children,
  ...props
}: React.ComponentProps<typeof UiAlertDialogContent>) {
  return (
    <UiAlertDialogContent className={className} {...props}>
      <OverlayModalScope />
      {children}
    </UiAlertDialogContent>
  );
}

export type AppPopoverContentProps = React.ComponentProps<
  typeof UiPopoverContent
>;

// Renders a floating PopoverContent over `@/components/ui/popover` with modal/floating scope registration.
export function AppPopoverContent({
  children,
  ...props
}: AppPopoverContentProps) {
  return (
    <UiPopoverContent {...props}>
      <FloatingOverlayScope />
      {children}
    </UiPopoverContent>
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

// Renders a Button wrapped in a focusable disabled Tooltip when disabledReason is provided.
export function GuardedActionButton({
  disabled = false,
  disabledReason,
  tooltipSide = "top",
  children,
  ...props
}: ButtonProps & {
  disabledReason?: string | null;
  tooltipSide?: "top" | "bottom" | "left" | "right";
}) {
  const reasonId = React.useId();
  if (!disabled || !disabledReason) {
    return (
      <Button disabled={disabled} {...props}>
        {children}
      </Button>
    );
  }
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              {...props}
              aria-describedby={mergeAriaDescribedBy(
                props["aria-describedby"],
                reasonId,
              )}
              disabled
              focusableWhenDisabled
              onClick={undefined}
            />
          }
        >
          {children}
        </TooltipTrigger>
        <AppTooltipContent side={tooltipSide}>
          <span className="text-sm">{disabledReason}</span>
        </AppTooltipContent>
      </Tooltip>
      <span id={reasonId} className="sr-only">
        {disabledReason}
      </span>
    </>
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
