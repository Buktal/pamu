/**
 * Shared accessible confirmation dialog composition built on `@/components/ui/alert-dialog`.
 * Unifies tone icon badges, heading/description hierarchy, scrollable body slots, non-dismissible busy locks,
 * and multi-button footers across destructive actions and guarded host transitions.
 */

import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import { AlertTriangle, Info, ShieldAlert, X } from "lucide-react";
import * as React from "react";
import {
  AlertDialog,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { useModalScope } from "@/state";
import { Button } from "./Button";
import { AppAlertDialogContent } from "./Overlays";

const confirmToneIconVariants = cva(
  "flex size-8 shrink-0 items-center justify-center rounded-lg border [&_svg]:size-4",
  {
    variants: {
      tone: {
        warning: "border-warning bg-warning-surface text-warning",
        destructive:
          "border-destructive bg-destructive-surface text-destructive",
        info: "border-info bg-info-surface text-info",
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
  /** Uses contextual AlertDialog headings when mounted inside an AlertDialog root. */
  withinAlertDialog?: boolean;
  className?: string;
}

export interface ConfirmDialogProps
  extends Omit<ConfirmDialogBodyProps, "withinAlertDialog"> {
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

// Renders the shared header, body slot, and action footer for contextual or standalone content.
export function ConfirmDialogBody({
  tone = "warning",
  busy = false,
  icon,
  title,
  description,
  children,
  footer,
  withinAlertDialog = false,
  className,
}: ConfirmDialogBodyProps) {
  const titleClass = "text-xl font-semibold text-foreground";
  const descriptionClass = "text-sm text-muted-foreground";

  return (
    <div className={cn("flex flex-col gap-4", className)}>
      <div className="flex flex-col gap-2">
        <div className="flex items-center gap-2.5 pr-6">
          <div className={confirmToneIconVariants({ tone })}>
            {busy ? (
              <Spinner className="size-4" />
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

      {children}

      {footer ? (
        <div className="flex flex-wrap items-center justify-end gap-2">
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
  closeLabel = "Close",
  contentTestId,
  contentClassName,
  initialFocus,
  ...bodyProps
}: ConfirmDialogProps) {
  const modalScopeId = React.useId();
  useModalScope(`confirm-dialog:${modalScopeId}`, open);

  // Blocks backdrop and Escape dismissal whenever an irreversible save or shutdown is in progress.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && locked) return;
    onOpenChange(nextOpen);
  };

  return (
    <AlertDialog open={open} onOpenChange={handleOpenChange}>
      <AppAlertDialogContent
        data-testid={contentTestId}
        initialFocus={initialFocus}
        className={contentClassName}
      >
        {showCloseButton && !locked ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={closeLabel}
            onClick={() => handleOpenChange(false)}
            className="absolute top-3 right-3 text-muted-foreground"
          >
            <X />
          </Button>
        ) : null}
        <ConfirmDialogBody {...bodyProps} withinAlertDialog />
      </AppAlertDialogContent>
    </AlertDialog>
  );
}
