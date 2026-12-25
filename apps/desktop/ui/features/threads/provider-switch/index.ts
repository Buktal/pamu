/**
 * Public facade for same-thread provider switching and deterministic handoff UI.
 */

export { HandoffDivider, HandoffDividerBody } from "./HandoffDivider";

export {
  type PendingProviderSwitchDraft,
  useProviderSwitchStore,
} from "./providerSwitchStore";
export { SwitchStrip } from "./SwitchStrip";
export {
  type ThreadProviderSwitchBinding,
  useThreadProviderSwitch,
} from "./useThreadProviderSwitch";
