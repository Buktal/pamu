/**
 * Paced vertical rolling summary container for live work, tool, and subagent status tickers.
 * Uses `motion/react` AnimatePresence with `popLayout` and honors reduced-motion preferences.
 */

import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";
import {
  SUMMARY_ROLL_TRANSITION_MS,
  type SummaryContentSnapshot,
  useQueuedSummaryPlayback,
} from "./useQueuedSummaryPlayback";

const SUMMARY_ROLL_TRANSITION = {
  duration: SUMMARY_ROLL_TRANSITION_MS / 1000,
  ease: [0.4, 0, 0.2, 1],
} as const;

export interface QueuedSummaryContentProps {
  contentKey: string;
  primaryText: ReactNode;
  enabled: boolean;
}

// Plays queued summary transitions vertically when live updates are enabled and motion is allowed.
function AnimatedSummaryContent({
  content,
}: {
  content: SummaryContentSnapshot;
}) {
  const rendered = useQueuedSummaryPlayback(content);

  return (
    <span className="relative inline-flex min-w-0 items-center gap-2 overflow-hidden align-middle">
      <AnimatePresence initial={false} mode="popLayout">
        <motion.span
          key={rendered.key}
          className="inline-flex min-w-0 items-center gap-2"
          initial={{ y: "0.8em", opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: "-0.8em", opacity: 0 }}
          transition={SUMMARY_ROLL_TRANSITION}
        >
          {rendered.primaryText}
        </motion.span>
      </AnimatePresence>
    </span>
  );
}

// Renders live summary content statically when disabled/reduced-motion, or queued vertically while streaming.
export function QueuedSummaryContent({
  contentKey,
  primaryText,
  enabled,
}: QueuedSummaryContentProps) {
  const reducedMotion = useReducedMotion();
  const shouldAnimate = enabled && !reducedMotion;

  if (!shouldAnimate) {
    return <>{primaryText}</>;
  }

  return (
    <AnimatedSummaryContent
      content={{
        key: contentKey,
        primaryText,
      }}
    />
  );
}
