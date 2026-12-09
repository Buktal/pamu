/**
 * Public facade for native read-only Subagent projection UI:
 * - Plane 1: `SubagentSummaryRow` (parent timeline compact single-line row + lightweight inline disclosure)
 * - Plane 2: `SubagentActivityCapsule` (stacked-avatar pill above composer with stop controls)
 * - Plane 3: `SubagentSidePane` (right sibling side-pane multi-tab read-only trace viewer)
 * - Plane 4: `SubagentOriginBadge` (bubbled interaction origin badge)
 * - Store: `useSubagentStore` (16-item ended LRU cache + live stream integration)
 */

export { subagentsLocale } from "./i18n";
export {
  formatSubagentElapsed,
  SubagentActivityCapsule,
  type SubagentActivityCapsuleProps,
} from "./SubagentActivityCapsule";
export {
  SubagentOriginBadge,
  type SubagentOriginBadgeProps,
} from "./SubagentOriginBadge";
export {
  SubagentSidePane,
  SubagentSidePaneBody,
  type SubagentSidePaneBodyProps,
  type SubagentSidePaneProps,
} from "./SubagentSidePane";
export {
  SubagentStatusAvatar,
  SubagentSummaryRow,
  type SubagentSummaryRowItem,
  type SubagentSummaryRowProps,
} from "./SubagentSummaryRow";
export {
  isSubagentActiveStatus,
  isSubagentTerminalStatus,
  type SubagentDetailEntry,
  type SubagentStoreState,
  subagentCacheKey,
  touchEndedSubagentLru,
  useSubagentStore,
} from "./subagentStore";
