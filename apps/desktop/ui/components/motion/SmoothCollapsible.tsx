/**
 * Smooth height-and-opacity collapsible wrapper built over CLI-owned `@/components/ui/collapsible`
 * and Base UI's panel height measurement (`--collapsible-panel-height`).
 */

import { cn } from "cn";
import type * as React from "react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";

export interface SmoothCollapsibleContentProps
  extends React.ComponentProps<typeof CollapsibleContent> {
  innerClassName?: string;
}

// Renders a Collapsible panel with synchronized 300ms height and direct-child opacity transitions.
export function SmoothCollapsibleContent({
  className,
  innerClassName,
  children,
  ...props
}: SmoothCollapsibleContentProps) {
  return (
    <CollapsibleContent
      className={cn("pamu-collapsible-panel", className)}
      {...props}
    >
      <div className={cn("pamu-collapsible-inner", innerClassName)}>
        {children}
      </div>
    </CollapsibleContent>
  );
}

export { Collapsible, CollapsibleTrigger };
