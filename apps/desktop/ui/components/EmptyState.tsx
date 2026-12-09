/**
 * Shared empty-state composition built on CLI-owned `@/components/ui/empty`.
 * Consolidates the repeated icon-frame, heading, secondary description, and action layout
 * across panes, dialogs, and empty conversation/workspace views using DESIGN.md `text-ui-*` scale.
 */

import type * as React from "react";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { cn } from "@/lib/utils";

export interface EmptyStateProps
  extends Omit<React.ComponentProps<"div">, "title"> {
  icon?: React.ReactNode;
  title: React.ReactNode;
  description?: React.ReactNode;
  action?: React.ReactNode;
  compact?: boolean;
}

// Renders a centered empty state with DESIGN.md semantic typography and optional icon media and CTA slot.
export function EmptyState({
  icon,
  title,
  description,
  action,
  compact = false,
  className,
  ...props
}: EmptyStateProps) {
  return (
    <Empty
      className={cn(
        "border-0",
        compact ? "gap-2.5 p-4" : "gap-3.5 p-6",
        className,
      )}
      {...props}
    >
      <EmptyHeader className={compact ? "gap-1.5" : "gap-2"}>
        {icon ? (
          <EmptyMedia
            variant="icon"
            className={cn(
              "mb-0.5 border border-border-subtle bg-surface text-muted-foreground",
              compact ? "size-8 rounded-lg" : "size-10 rounded-xl",
            )}
          >
            {icon}
          </EmptyMedia>
        ) : null}
        <EmptyTitle
          className={cn(
            "font-medium text-foreground",
            compact ? "text-ui-control" : "text-ui-base",
          )}
        >
          {title}
        </EmptyTitle>
        {description ? (
          <EmptyDescription className="text-ui-sm text-muted-foreground">
            {description}
          </EmptyDescription>
        ) : null}
      </EmptyHeader>
      {action ? <EmptyContent>{action}</EmptyContent> : null}
    </Empty>
  );
}
