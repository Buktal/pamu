/**
 * WAI-ARIA combobox state, deterministic listbox/option IDs, and IME-safe keyboard
 * navigation hooks shared by searchable popover pickers in `apps/desktop/ui/`.
 */

import { type KeyboardEvent, useCallback, useId, useMemo, useRef } from "react";
import {
  createImeCompositionGuard,
  type ImeCompositionGuard,
  isSubmitEnterBlocked,
  shouldSuppressImeKeyEvent,
} from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";

export interface SearchableComboboxAriaInputProps {
  role: "combobox";
  "aria-expanded": boolean;
  "aria-controls": string | undefined;
  "aria-autocomplete": "list";
  "aria-activedescendant": string | undefined;
}

export interface SearchableComboboxAriaListboxProps {
  id: string;
  role: "listbox";
}

export interface SearchableComboboxAriaOptionProps {
  id: string;
  role: "option";
  "aria-selected": boolean;
}

export interface UseSearchableComboboxAriaParams {
  open: boolean;
  itemCount: number;
  activeIndex: number;
  listboxId?: string;
}

export interface UseSearchableComboboxAriaResult {
  listboxId: string;
  activeOptionId: string | undefined;
  getOptionId: (index: number) => string;
  inputAriaProps: SearchableComboboxAriaInputProps;
  listboxAriaProps: SearchableComboboxAriaListboxProps;
  getOptionProps: (
    index: number,
    selected: boolean,
  ) => SearchableComboboxAriaOptionProps;
}

export interface ComboboxKeyDownEvent {
  key: string;
  keyCode?: number;
  repeat?: boolean;
  defaultPrevented?: boolean;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  nativeEvent?: {
    key: string;
    keyCode?: number;
    isComposing?: boolean;
    repeat?: boolean;
  };
  preventDefault: () => void;
  stopPropagation: () => void;
}

export interface HandleComboboxKeyDownParams {
  itemCount: number;
  activeIndex: number;
  query: string;
  imeGuard?: Pick<ImeCompositionGuard, "isComposingOrRecentlyEnded">;
  onActiveIndexChange: (nextIndex: number) => void;
  onSelectIndex: (index: number) => void;
  onClearQuery: () => void;
}

// Formats a deterministic DOM id for a combobox option row within its owning listbox.
export function getComboboxOptionId(listboxId: string, index: number): string {
  return `${listboxId}-option-${index}`;
}

// Computes stable listbox/option IDs and WAI-ARIA combobox attributes for a searchable picker.
export function useSearchableComboboxAria({
  open,
  itemCount,
  activeIndex,
  listboxId: explicitListboxId,
}: UseSearchableComboboxAriaParams): UseSearchableComboboxAriaResult {
  const generatedListboxId = useId();
  const listboxId = explicitListboxId ?? generatedListboxId;
  const hasItems = open && itemCount > 0;
  const activeOptionId =
    hasItems && activeIndex >= 0 && activeIndex < itemCount
      ? getComboboxOptionId(listboxId, activeIndex)
      : undefined;

  const getOptionId = useCallback(
    (index: number) => getComboboxOptionId(listboxId, index),
    [listboxId],
  );

  const inputAriaProps = useMemo<SearchableComboboxAriaInputProps>(
    () => ({
      role: "combobox",
      "aria-expanded": open,
      "aria-controls": hasItems ? listboxId : undefined,
      "aria-autocomplete": "list",
      "aria-activedescendant": activeOptionId,
    }),
    [activeOptionId, hasItems, listboxId, open],
  );

  const listboxAriaProps = useMemo<SearchableComboboxAriaListboxProps>(
    () => ({
      id: listboxId,
      role: "listbox",
    }),
    [listboxId],
  );

  const getOptionProps = useCallback(
    (index: number, selected: boolean): SearchableComboboxAriaOptionProps => ({
      id: getComboboxOptionId(listboxId, index),
      role: "option",
      "aria-selected": selected,
    }),
    [listboxId],
  );

  return {
    listboxId,
    activeOptionId,
    getOptionId,
    inputAriaProps,
    listboxAriaProps,
    getOptionProps,
  };
}

// Handles ArrowDown/ArrowUp/Home/End/Enter/Escape for searchable combobox inputs with IME guards.
export function handleComboboxKeyDown(
  event: ComboboxKeyDownEvent,
  params: HandleComboboxKeyDownParams,
): boolean {
  const {
    itemCount,
    activeIndex,
    query,
    imeGuard,
    onActiveIndexChange,
    onSelectIndex,
    onClearQuery,
  } = params;

  const nativeEvent = {
    key: event.nativeEvent?.key ?? event.key,
    keyCode: event.nativeEvent?.keyCode ?? event.keyCode ?? 0,
    isComposing: event.nativeEvent?.isComposing ?? event.isComposing ?? false,
    repeat: event.nativeEvent?.repeat ?? event.repeat ?? false,
  };

  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (isImeComposing(nativeEvent)) return false;
    if (itemCount <= 0) return false;
    event.preventDefault();
    const safeIndex =
      activeIndex >= 0 && activeIndex < itemCount ? activeIndex : 0;
    const nextIndex =
      event.key === "ArrowDown"
        ? (safeIndex + 1) % itemCount
        : (safeIndex - 1 + itemCount) % itemCount;
    onActiveIndexChange(nextIndex);
    return true;
  }

  if (event.key === "Home" || event.key === "End") {
    if (isImeComposing(nativeEvent)) return false;
    if (itemCount <= 0) return false;
    event.preventDefault();
    onActiveIndexChange(event.key === "Home" ? 0 : itemCount - 1);
    return true;
  }

  if (event.key === "Enter") {
    const blocked = imeGuard
      ? isSubmitEnterBlocked(nativeEvent, imeGuard)
      : isImeComposing(nativeEvent) || nativeEvent.repeat;
    if (blocked || activeIndex < 0 || activeIndex >= itemCount) return false;
    event.preventDefault();
    onSelectIndex(activeIndex);
    return true;
  }

  if (event.key === "Escape" || event.key === "Process") {
    if (shouldSuppressImeKeyEvent(event, imeGuard)) return false;
    if (
      event.key === "Escape" &&
      !event.defaultPrevented &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      query.length > 0
    ) {
      event.preventDefault();
      event.stopPropagation();
      onClearQuery();
      return true;
    }
  }

  return false;
}

export interface UseComboboxKeyboardParams {
  itemCount: number;
  activeIndex: number;
  query: string;
  onActiveIndexChange: (nextIndex: number) => void;
  onSelectIndex: (index: number) => void;
  onClearQuery: () => void;
}

// Binds IME composition tracking and keyboard navigation handlers for a combobox search input.
export function useComboboxKeyboard({
  itemCount,
  activeIndex,
  query,
  onActiveIndexChange,
  onSelectIndex,
  onClearQuery,
}: UseComboboxKeyboardParams) {
  const imeGuardRef = useRef(createImeCompositionGuard());

  const handleCompositionStart = useCallback(() => {
    imeGuardRef.current.onCompositionStart();
  }, []);

  const handleCompositionEnd = useCallback(() => {
    imeGuardRef.current.onCompositionEnd();
  }, []);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      handleComboboxKeyDown(event, {
        itemCount,
        activeIndex,
        query,
        imeGuard: imeGuardRef.current,
        onActiveIndexChange,
        onSelectIndex,
        onClearQuery,
      });
    },
    [
      activeIndex,
      itemCount,
      onActiveIndexChange,
      onClearQuery,
      onSelectIndex,
      query,
    ],
  );

  return {
    handleCompositionStart,
    handleCompositionEnd,
    handleKeyDown,
  };
}
