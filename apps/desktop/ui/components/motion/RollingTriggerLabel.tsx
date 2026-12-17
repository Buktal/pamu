/**
 * Reusable vertical rolling text transition for compact toolbar triggers (model and permission selectors).
 * Uses `motion/react` AnimatePresence with `popLayout` and honors system reduced-motion preferences.
 */

import { cn } from "cn";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";

export interface RollingTriggerLabelProps {
  labelKey: string;
  label: string;
  className?: string;
}

const ROLL_EASE = [0.4, 0, 0.2, 1] as const;

// Animates compact label switches vertically (`±0.75em`, 200ms) while keeping truncation intact.
export function RollingTriggerLabel({
  labelKey,
  label,
  className,
}: RollingTriggerLabelProps) {
  const reducedMotion = useReducedMotion();

  if (reducedMotion) {
    return <span className={cn("truncate", className)}>{label}</span>;
  }

  return (
    <span
      className={cn(
        "relative inline-grid min-w-0 overflow-hidden align-middle",
        className,
      )}
    >
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span
          key={labelKey}
          initial={{ y: "0.75em", opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: "-0.75em", opacity: 0 }}
          transition={{ duration: 0.2, ease: ROLL_EASE }}
          className="col-start-1 row-start-1 truncate"
        >
          {label}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}
