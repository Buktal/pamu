/**
 * Public facade for the native thread forking UI submodule (`features/threads/fork/`).
 * Exposes capability gating helpers, the React-free fork execution command, the turn-tail
 * destination selector menu, and the horizontal `ForkNoticeDivider`.
 */

export {
  ForkDestinationMenu,
  ForkDestinationMenuItems,
} from "./ForkDestinationMenu";
export {
  ForkNoticeDivider,
  type ForkNoticeTurnItem,
} from "./ForkNoticeDivider";
export {
  evaluateSidebarThreadForkAvailability,
  evaluateTurnForkAvailability,
  type ForkAvailability,
  isEarlierTurnInBinding,
} from "./forkModel";
export {
  executeForkThread,
  type ForkThreadOptions,
} from "./forkThreadCommand";
export {
  type ThreadForkContext,
  useThreadForkContext,
} from "./useThreadForkContext";
