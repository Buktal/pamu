/**
 * Narrow facade exporting shared motion primitives (smooth collapsible, rolling labels, and panel motion).
 */
export { RollingTriggerLabel } from "./RollingTriggerLabel";
export { prefersReducedMotion, subscribeReducedMotion } from "./reducedMotion";
export { ScrollFadeViewport } from "./ScrollFadeViewport";
export {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "./SmoothCollapsible";
export { useAnimatedResizablePanel } from "./useAnimatedResizablePanel";
