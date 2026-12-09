/**
 * Public facade for the native thread forking UI submodule (`features/threads/fork/`).
 * Exposes capability gating helpers, the React-free fork execution command, the turn-tail
 * destination selector menu, and the horizontal `ForkNoticeDivider`.
 */

export {
  ForkDestinationMenu,
  type ForkDestinationMenuProps,
} from "./ForkDestinationMenu";
export {
  ForkNoticeDivider,
  type ForkNoticeDividerProps,
  type ForkNoticeTurnItem,
} from "./ForkNoticeDivider";
export {
  evaluateSidebarThreadForkAvailability,
  evaluateTurnForkAvailability,
  type ForkAvailability,
  isEarlierTurnInBinding,
  type SidebarForkAvailabilityInput,
  type TurnForkAvailabilityInput,
} from "./forkModel";
export {
  type ExecuteForkThreadDeps,
  type ExecuteForkThreadParams,
  executeForkThread,
} from "./forkThreadCommand";
export {
  type ThreadForkContext,
  type UseThreadForkContextParams,
  useThreadForkContext,
} from "./useThreadForkContext";
