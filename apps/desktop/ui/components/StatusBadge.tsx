/**
 * Semantic status pill composition built on CLI-owned `@/components/ui/badge`.
 * Maps runtime/domain states directly onto DESIGN.md `*-surface` and `*-surface-foreground` tokens
 * with consistent `text-ui-xs` sizing.
 */

import { cva, type VariantProps } from "class-variance-authority";
import type * as React from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";

const statusBadgeVariants = cva(
  "h-auto rounded-md border px-1.5 py-0.5 text-ui-xs font-medium leading-none",
  {
    variants: {
      tone: {
        neutral: "border-border-subtle bg-surface text-muted-foreground",
        info: "border-info bg-info-surface text-info-surface-foreground",
        success:
          "border-success bg-success-surface text-success-surface-foreground",
        warning:
          "border-warning bg-warning-surface text-warning-surface-foreground",
        destructive:
          "border-destructive bg-destructive-surface text-destructive-surface-foreground",
      },
      shape: {
        rounded: "rounded-md",
        pill: "rounded-full px-2",
      },
    },
    defaultVariants: {
      tone: "neutral",
      shape: "rounded",
    },
  },
);

export type StatusBadgeTone = NonNullable<
  VariantProps<typeof statusBadgeVariants>["tone"]
>;

export interface StatusBadgeProps
  extends Omit<React.ComponentProps<typeof Badge>, "variant"> {
  tone?: StatusBadgeTone;
  shape?: VariantProps<typeof statusBadgeVariants>["shape"];
}

// Renders a compact semantic status badge using DESIGN.md surface/foreground token pairs.
export function StatusBadge({
  tone = "neutral",
  shape = "rounded",
  className,
  ...props
}: StatusBadgeProps) {
  return (
    <Badge
      variant="outline"
      className={cn(statusBadgeVariants({ tone, shape }), className)}
      {...props}
    />
  );
}
