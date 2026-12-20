/**
 * Narrow facade exporting shared motion primitives (smooth collapsible, rolling labels, and panel motion).
 */
export {
  RollingTriggerLabel,
  type RollingTriggerLabelProps,
} from "./RollingTriggerLabel";
export {
  ScrollFadeViewport,
  type ScrollFadeViewportProps,
} from "./ScrollFadeViewport";
export {
  Collapsible,
  CollapsibleTrigger,
  prefersReducedMotion,
  SmoothCollapsibleContent,
  type SmoothCollapsibleContentProps,
} from "./SmoothCollapsible";
export {
  type AnimatedResizablePanelOptions,
  useAnimatedResizablePanel,
} from "./useAnimatedResizablePanel";
