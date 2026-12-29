/**
 * Semantic status pill composition built on CLI-owned `@/components/ui/badge`.
 * Maps runtime/domain states directly onto DESIGN.md `*-surface` and `*-surface-foreground` tokens
 * with consistent `text-xs` sizing.
 */

import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "cn";
import type * as React from "react";
import { Badge } from "@/components/ui/badge";

const statusBadgeVariants = cva(
  "h-auto rounded-md border-0 px-1.5 py-0.5 text-xs font-medium leading-none",
  {
    variants: {
      tone: {
        neutral: "bg-surface text-muted-foreground",
        info: "bg-info-surface text-info-surface-foreground",
        success: "bg-success-surface text-success-surface-foreground",
        warning: "bg-warning-surface text-warning-surface-foreground",
        destructive:
          "bg-destructive-surface text-destructive-surface-foreground",
      },
    },
    defaultVariants: {
      tone: "neutral",
    },
  },
);

export type StatusBadgeTone = NonNullable<
  VariantProps<typeof statusBadgeVariants>["tone"]
>;

export interface StatusBadgeProps
  extends Omit<React.ComponentProps<typeof Badge>, "variant"> {
  tone?: StatusBadgeTone;
}

// Renders a compact borderless tonal status badge using DESIGN.md surface/foreground token pairs.
export function StatusBadge({
  tone = "neutral",
  className,
  ...props
}: StatusBadgeProps) {
  return (
    <Badge
      variant="outline"
      className={cn(statusBadgeVariants({ tone }), className)}
      {...props}
    />
  );
}
