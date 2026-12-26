/**
 * Shared accessible confirmation dialog composition built on `@/components/ui/alert-dialog`.
 * Unifies tone icon badges, heading/description hierarchy, scrollable body slots, non-dismissible busy locks,
 * and multi-button footers across destructive actions and guarded host transitions.
 */

import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { AlertTriangle, Info, ShieldAlert, X } from "lucide-react";
import type * as React from "react";
import { useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  type AppButtonVariant,
  BUTTON_VARIANT_DATA_ATTR,
  Button,
} from "./Button";
import { AppAlertDialogContent } from "./Overlays";
import { AppSpinner } from "./Spinner";

const confirmToneIconVariants = cva(
  "flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4",
  {
    variants: {
      tone: {
        warning:
          "border-warning/30 bg-warning-surface text-warning-surface-foreground",
        destructive:
          "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground",
        info: "border-info/30 bg-info-surface text-info-surface-foreground",
        neutral: "border-border-subtle bg-surface text-foreground",
      },
    },
    defaultVariants: {
      tone: "warning",
    },
  },
);

export type ConfirmDialogTone = NonNullable<
  VariantProps<typeof confirmToneIconVariants>["tone"]
>;

export interface ConfirmDialogBodyProps {
  tone?: ConfirmDialogTone;
  busy?: boolean;
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  children?: React.ReactNode;
  footer?: React.ReactNode;
  footerRef?: React.RefObject<HTMLDivElement | null>;
  /** Uses contextual AlertDialog headings when mounted inside an AlertDialog root. */
  withinAlertDialog?: boolean;
  className?: string;
}

export interface ConfirmDialogProps
  extends Omit<ConfirmDialogBodyProps, "withinAlertDialog" | "footerRef"> {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  locked?: boolean;
  showCloseButton?: boolean;
  closeLabel?: string;
  contentTestId?: string;
  contentClassName?: string;
  initialFocus?: React.ComponentProps<
    typeof AppAlertDialogContent
  >["initialFocus"];
}

// Selects the default semantic icon matching a confirmation dialog tone.
function renderDefaultToneIcon(tone: ConfirmDialogTone): React.ReactNode {
  switch (tone) {
    case "destructive":
      return <ShieldAlert />;
    case "info":
      return <Info />;
    default:
      return <AlertTriangle />;
  }
}

export const CONFIRM_DEFAULT_FOCUS_ATTR = "data-default-focus";

const SAFE_DISMISS_BUTTON_VARIANTS: readonly AppButtonVariant[] = [
  "outline",
  "secondary",
  "ghost",
];

// Resolves the safe default focus target inside a confirmation dialog footer without picking corner close or destructive buttons.
export function resolveConfirmDialogDefaultFocus(
  footerEl: HTMLElement | null,
): HTMLElement | null {
  if (!footerEl) return null;
  const buttons = Array.from(
    footerEl.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
  );
  if (buttons.length === 0) return null;
  const explicit = buttons.find(
    (btn) => btn.getAttribute(CONFIRM_DEFAULT_FOCUS_ATTR) === "true",
  );
  if (explicit) return explicit;
  return (
    buttons.find((btn) => {
      const variant = btn.getAttribute(BUTTON_VARIANT_DATA_ATTR);
      return SAFE_DISMISS_BUTTON_VARIANTS.some(
        (allowed) => allowed === variant,
      );
    }) ?? null
  );
}

// Renders the shared header, body slot, and action footer for contextual or standalone content.
export function ConfirmDialogBody({
  tone = "warning",
  busy = false,
  icon,
  title,
  description,
  children,
  footer,
  footerRef,
  withinAlertDialog = false,
  className,
}: ConfirmDialogBodyProps) {
  const titleClass = "text-xl font-semibold text-foreground";
  const descriptionClass = "text-sm text-pretty text-muted-foreground";

  return (
    <div
      className={cn(
        "flex flex-col gap-4",
        withinAlertDialog && "min-h-0 flex-1",
        className,
      )}
    >
      <div className="flex shrink-0 flex-col gap-2">
        <div className="flex items-center gap-2.5 pr-9">
          <div className={confirmToneIconVariants({ tone })}>
            {busy ? (
              <AppSpinner className="size-4" />
            ) : (
              (icon ?? renderDefaultToneIcon(tone))
            )}
          </div>
          {withinAlertDialog ? (
            <AlertDialogTitle className={titleClass}>{title}</AlertDialogTitle>
          ) : (
            <h2 className={titleClass}>{title}</h2>
          )}
        </div>
        {description ? (
          withinAlertDialog ? (
            <AlertDialogDescription className={descriptionClass}>
              {description}
            </AlertDialogDescription>
          ) : (
            <p className={descriptionClass}>{description}</p>
          )
        ) : null}
      </div>

      {children ? (
        withinAlertDialog ? (
          <div className="min-h-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]">
            {children}
          </div>
        ) : (
          children
        )
      ) : null}

      {footer ? (
        <div
          ref={footerRef}
          data-slot="confirm-dialog-footer"
          className={cn(
            "flex shrink-0 flex-wrap items-center justify-end gap-2",
            withinAlertDialog
              ? "-mx-5 -mb-5 rounded-b-2xl border-t border-border-subtle bg-surface px-5 py-3.5"
              : "border-t border-border-subtle pt-3",
          )}
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
}

// Renders a locked-safe modal AlertDialog wrapping ConfirmDialogBody with optional corner close control.
export function ConfirmDialog({
  open,
  onOpenChange,
  locked = false,
  showCloseButton = true,
  closeLabel,
  contentTestId,
  contentClassName,
  initialFocus,
  ...bodyProps
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  const resolvedCloseLabel = closeLabel ?? t("about.close");
  // Blocks backdrop and Escape dismissal whenever an irreversible save or shutdown is in progress.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && locked) return;
    onOpenChange(nextOpen);
  };
  const popupRef = useRef<HTMLDivElement | null>(null);
  const footerRef = useRef<HTMLDivElement | null>(null);
  const resolvedInitialFocus = useMemo(
    () =>
      initialFocus ??
      (() =>
        resolveConfirmDialogDefaultFocus(footerRef.current) ??
        popupRef.current ??
        false),
    [initialFocus],
  );

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AppAlertDialogContent
        ref={popupRef}
        data-testid={contentTestId}
        initialFocus={resolvedInitialFocus}
        className={cn(
          "flex max-h-[85dvh] flex-col overflow-hidden",
          contentClassName,
        )}
      >
        <ConfirmDialogBody
          {...bodyProps}
          footerRef={footerRef}
          withinAlertDialog
        />
        {showCloseButton && !locked ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={resolvedCloseLabel}
            onClick={() => handleOpenChange(false)}
            className="absolute top-3.5 right-3.5 text-muted-foreground"
          >
            <X />
          </Button>
        ) : null}
      </AppAlertDialogContent>
    </AlertDialog>
  );
}
