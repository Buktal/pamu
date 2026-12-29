/**
 * Semantic-tone alert banner composition built on CLI-owned `@/components/ui/alert`.
 * Standardizes DESIGN.md surface/foreground token pairings (`info`, `warning`, `destructive`, `success`, `neutral`),
 * proper ARIA live roles (`alert` for errors/warnings, `status` for neutral/info/success), and trailing actions.
 */

import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

const statusAlertVariants = cva(
  "flex flex-wrap items-start justify-between gap-2.5 border [&>svg]:hidden",
  {
    variants: {
      tone: {
        neutral: "border-border-subtle bg-surface text-foreground",
        info: "border-info/30 bg-info-surface text-info-surface-foreground",
        success:
          "border-success/30 bg-success-surface text-success-surface-foreground",
        warning:
          "border-warning/30 bg-warning-surface text-warning-surface-foreground",
        destructive:
          "border-destructive/30 bg-destructive-surface text-destructive-surface-foreground",
      },
      density: {
        default: "rounded-lg px-3 py-2",
        compact: "rounded-md px-2.5 py-1.5",
      },
      flush: {
        true: "rounded-none border-0 border-b",
        false: "",
      },
    },
    defaultVariants: {
      tone: "neutral",
      density: "default",
      flush: false,
    },
  },
);

const statusAlertBodyVariants = cva("flex min-w-0 flex-1 items-start gap-2", {
  variants: {
    density: {
      default: "text-sm",
      compact: "text-xs",
    },
  },
  defaultVariants: {
    density: "default",
  },
});

const statusAlertIconVariants = cva("mt-0.5 shrink-0 [&_svg]:size-3.5", {
  variants: {
    tone: {
      neutral: "text-muted-foreground",
      info: "text-info-surface-foreground",
      success: "text-success-surface-foreground",
      warning: "text-warning-surface-foreground",
      destructive: "text-destructive-surface-foreground",
    },
  },
  defaultVariants: {
    tone: "neutral",
  },
});

export type StatusAlertTone = NonNullable<
  VariantProps<typeof statusAlertVariants>["tone"]
>;

export interface StatusAlertProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  tone?: StatusAlertTone;
  density?: VariantProps<typeof statusAlertVariants>["density"];
  flush?: boolean;
  icon?: React.ReactNode;
  title?: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  role?: "alert" | "status";
}

// Renders a DESIGN.md semantic banner wrapping Alert with accessible live-region roles and responsive action slots.
export function StatusAlert({
  tone = "neutral",
  density = "default",
  flush = false,
  icon,
  title,
  description,
  action,
  children,
  role,
  className,
  ...props
}: StatusAlertProps) {
  const resolvedRole =
    role ?? (tone === "destructive" || tone === "warning" ? "alert" : "status");

  return (
    <Alert
      role={resolvedRole}
      variant={tone === "destructive" ? "destructive" : "default"}
      className={cn(statusAlertVariants({ tone, density, flush }), className)}
      {...props}
    >
      <div className={statusAlertBodyVariants({ density })}>
        {icon ? (
          <span
            aria-hidden="true"
            className={statusAlertIconVariants({ tone })}
          >
            {icon}
          </span>
        ) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          {title ? (
            <AlertTitle className="font-medium text-current">
              {title}
            </AlertTitle>
          ) : null}
          {description ? (
            <AlertDescription
              className={cn("text-current", density === "compact" && "text-xs")}
            >
              {description}
            </AlertDescription>
          ) : null}
          {children}
        </div>
      </div>
      {action ? (
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {action}
        </div>
      ) : null}
    </Alert>
  );
}
