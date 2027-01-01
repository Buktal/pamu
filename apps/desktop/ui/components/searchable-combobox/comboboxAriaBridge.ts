/**
 * Context bridge allowing floating completion listboxes (such as Lexical token popovers)
 * to mirror `aria-expanded`, `aria-controls`, `aria-autocomplete="list"`, and
 * `aria-activedescendant` onto their owning editable input while open.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export interface ComboboxAriaBridgeEntry {
  sourceId: string;
  open: boolean;
  controlsId: string | undefined;
  activeDescendantId: string | undefined;
}

export interface ComboboxAriaBridgeContextValue {
  activeEntry: ComboboxAriaBridgeEntry | null;
  publish: (entry: ComboboxAriaBridgeEntry) => void;
  clear: (sourceId: string) => void;
}

export const ComboboxAriaBridgeContext =
  createContext<ComboboxAriaBridgeContextValue | null>(null);

// Returns whether two bridge entries expose identical ARIA attributes.
function isSameBridgeEntry(
  left: ComboboxAriaBridgeEntry | undefined,
  right: ComboboxAriaBridgeEntry,
): boolean {
  return (
    left !== undefined &&
    left.open === right.open &&
    left.controlsId === right.controlsId &&
    left.activeDescendantId === right.activeDescendantId
  );
}

// Upserts an open bridge entry or removes it when closed, returning the previous array when unchanged.
export function upsertComboboxAriaBridgeEntry(
  prev: ReadonlyArray<ComboboxAriaBridgeEntry>,
  entry: ComboboxAriaBridgeEntry,
): ReadonlyArray<ComboboxAriaBridgeEntry> {
  if (!entry.open) {
    const next = prev.filter((item) => item.sourceId !== entry.sourceId);
    return next.length === prev.length ? prev : next;
  }
  const existing = prev.find((item) => item.sourceId === entry.sourceId);
  if (isSameBridgeEntry(existing, entry)) return prev;
  return [...prev.filter((item) => item.sourceId !== entry.sourceId), entry];
}

// Removes a bridge entry by sourceId, returning the previous array when absent.
export function removeComboboxAriaBridgeEntry(
  prev: ReadonlyArray<ComboboxAriaBridgeEntry>,
  sourceId: string,
): ReadonlyArray<ComboboxAriaBridgeEntry> {
  const next = prev.filter((item) => item.sourceId !== sourceId);
  return next.length === prev.length ? prev : next;
}

// Manages active combobox ARIA registrations from sibling completion popovers.
export function useComboboxAriaBridgeState(): ComboboxAriaBridgeContextValue {
  const [entries, setEntries] = useState<
    ReadonlyArray<ComboboxAriaBridgeEntry>
  >([]);

  const publish = useCallback((entry: ComboboxAriaBridgeEntry) => {
    setEntries((prev) => upsertComboboxAriaBridgeEntry(prev, entry));
  }, []);

  const clear = useCallback((sourceId: string) => {
    setEntries((prev) => removeComboboxAriaBridgeEntry(prev, sourceId));
  }, []);

  const activeEntry = entries.length > 0 ? entries[entries.length - 1] : null;

  return useMemo(
    () => ({ activeEntry, publish, clear }),
    [activeEntry, clear, publish],
  );
}

// Publishes a completion popover's active listbox and option IDs into the nearest ARIA bridge.
export function useComboboxAriaBridgeRegistration(
  entry: ComboboxAriaBridgeEntry,
): void {
  const bridge = useContext(ComboboxAriaBridgeContext);
  const { sourceId, open, controlsId, activeDescendantId } = entry;

  useEffect(() => {
    if (!bridge) return;
    if (open) {
      bridge.publish({ sourceId, open, controlsId, activeDescendantId });
    } else {
      bridge.clear(sourceId);
    }
  }, [activeDescendantId, bridge, controlsId, open, sourceId]);

  useEffect(() => {
    if (!bridge) return;
    return () => {
      bridge.clear(sourceId);
    };
  }, [bridge, sourceId]);
}
