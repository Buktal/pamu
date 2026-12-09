/**
 * Public facade for same-thread provider switching and deterministic handoff UI.
 */

export {
  ActiveSubagentsSwitchDialog,
  type ActiveSubagentsSwitchDialogProps,
} from "./ActiveSubagentsSwitchDialog";
export {
  HandoffDivider,
  HandoffDividerBody,
  type HandoffDividerBodyProps,
  type HandoffDividerProps,
  type HandoffTurnItem,
  PendingHandoffPreviewDivider,
  type PendingHandoffPreviewDividerProps,
} from "./HandoffDivider";
export { providerSwitchLocale } from "./i18n";
export {
  type PendingProviderSwitchDraft,
  type SwitchTargetOption,
  useProviderSwitchStore,
} from "./providerSwitchStore";
export { SwitchStrip, type SwitchStripProps } from "./SwitchStrip";
export {
  type ThreadProviderSwitchBinding,
  type UseThreadProviderSwitchParams,
  useThreadProviderSwitch,
} from "./useThreadProviderSwitch";
