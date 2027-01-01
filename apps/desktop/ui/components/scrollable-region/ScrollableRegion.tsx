/**
 * Shared overflow-aware keyboard-scrollable container primitive.
 * Applies `tabIndex={0}`, `role="region"`, and a localized `aria-label` only when content
 * overflows horizontally or vertically, paired with a WCAG 2.4.7 inset `:focus-visible` ring.
 */

import { cn } from "cn";
import type { ComponentProps, DependencyList } from "react";
import {
  SCROLLABLE_REGION_FOCUS_CLASS,
  useOverflowFocus,
} from "./useOverflowFocus";

interface ScrollableRegionOwnProps {
  /** Localized accessible region label exposed when the container overflows. */
  label: string;
  /** Disables overflow observation (for example when line wrapping is enabled). */
  disabled?: boolean;
  /** Optional dependency list that triggers re-measurement when content changes. */
  observeDeps?: DependencyList;
}

type ScrollableRegionDivProps = ScrollableRegionOwnProps &
  Omit<ComponentProps<"div">, "role"> & {
    as?: "div";
  };

type ScrollableRegionPreProps = ScrollableRegionOwnProps &
  Omit<ComponentProps<"pre">, "role"> & {
    as: "pre";
  };

type ScrollableRegionProps =
  ScrollableRegionDivProps | ScrollableRegionPreProps;

// Renders a semantic `<pre>` element wired to overflow-aware keyboard focus attributes.
function ScrollablePreRegion({
  as: _as,
  label,
  disabled,
  observeDeps,
  className,
  ref,
  onFocus,
  onBlur,
  ...props
}: ScrollableRegionPreProps) {
  const { ref: mergedRef, regionProps } = useOverflowFocus<HTMLPreElement>({
    label,
    ref,
    disabled,
    deps: observeDeps,
    onFocus,
    onBlur,
  });

  return (
    <pre
      ref={mergedRef}
      {...props}
      {...regionProps}
      className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
    />
  );
}

// Renders a `<div>` container wired to overflow-aware keyboard focus attributes.
function ScrollableDivRegion({
  as: _as,
  label,
  disabled,
  observeDeps,
  className,
  ref,
  onFocus,
  onBlur,
  ...props
}: ScrollableRegionDivProps) {
  const { ref: mergedRef, regionProps } = useOverflowFocus<HTMLDivElement>({
    label,
    ref,
    disabled,
    deps: observeDeps,
    onFocus,
    onBlur,
  });

  return (
    <div
      ref={mergedRef}
      {...props}
      {...regionProps}
      className={cn(SCROLLABLE_REGION_FOCUS_CLASS, className)}
    />
  );
}

// Renders an overflow-aware keyboard-scrollable `<div>` or `<pre>` region with a visible focus ring.
export function ScrollableRegion(props: ScrollableRegionProps) {
  if (props.as === "pre") {
    return <ScrollablePreRegion {...props} />;
  }
  return <ScrollableDivRegion {...props} />;
}
