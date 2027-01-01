/**
 * Public facade for shared searchable combobox popover components, ARIA hooks,
 * and the editable-surface combobox ARIA bridge.
 */

export {
  ComboboxAriaBridgeContext,
  type ComboboxAriaBridgeContextValue,
  type ComboboxAriaBridgeEntry,
  removeComboboxAriaBridgeEntry,
  upsertComboboxAriaBridgeEntry,
  useComboboxAriaBridgeRegistration,
  useComboboxAriaBridgeState,
} from "./comboboxAriaBridge";
export {
  SearchableComboboxOption,
  SearchableComboboxPanel,
  SearchableComboboxPopover,
} from "./SearchableComboboxPopover";
export {
  getComboboxOptionId,
  handleComboboxKeyDown,
  type UseSearchableComboboxAriaResult,
  useComboboxKeyboard,
  useSearchableComboboxAria,
} from "./useSearchableCombobox";
