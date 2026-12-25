/**
 * Pamu wrapper over the CLI-owned loading spinner primitive.
 * Keeps decorative spinners hidden from assistive tech by default (`aria-hidden="true"` without
 * `role="status"` or a hardcoded English label) unless the caller explicitly provides `aria-label`.
 */

import type * as React from "react";
import { Spinner as UiSpinner } from "@/components/ui/spinner";

export type AppSpinnerProps = React.ComponentProps<typeof UiSpinner>;

// Renders a decorative spinner by default, promoting to `role="status"` only when `aria-label` is supplied.
export function AppSpinner({
  "aria-label": ariaLabel,
  "aria-hidden": ariaHidden,
  role,
  ...props
}: AppSpinnerProps) {
  const hasLabel = typeof ariaLabel === "string" && ariaLabel.trim().length > 0;
  return (
    <UiSpinner
      aria-hidden={ariaHidden ?? (hasLabel ? undefined : "true")}
      role={role ?? (hasLabel ? "status" : undefined)}
      aria-label={hasLabel ? ariaLabel : undefined}
      {...props}
    />
  );
}
