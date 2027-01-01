/**
 * Shared searchable combobox popover primitive built on `Popover`, `AppPopoverContent`,
 * `AppInputGroup`, and `Pressable`. Standardizes WAI-ARIA combobox/listbox markup,
 * option row semantics, empty-state placement outside `role="listbox"`, and optional footers.
 */

import { cn } from "cn";
import { Search, X } from "lucide-react";
import type {
  ComponentProps,
  CompositionEventHandler,
  KeyboardEventHandler,
  ReactElement,
  ReactNode,
  Ref,
} from "react";
import { Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import type {
  SearchableComboboxAriaInputProps,
  SearchableComboboxAriaListboxProps,
  SearchableComboboxAriaOptionProps,
} from "./useSearchableCombobox";

export interface SearchableComboboxOptionProps
  extends Omit<ComponentProps<typeof Pressable>, "role" | "id"> {
  optionProps: SearchableComboboxAriaOptionProps;
  highlighted: boolean;
  optionRef?: Ref<HTMLButtonElement>;
}

// Renders one accessible `role="option"` row inside a searchable combobox listbox.
export function SearchableComboboxOption({
  optionProps,
  highlighted,
  optionRef,
  className,
  children,
  ...props
}: SearchableComboboxOptionProps) {
  return (
    <Pressable
      ref={optionRef}
      type="button"
      {...optionProps}
      className={cn(
        "flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 text-left text-base text-foreground transition-colors outline-none select-none focus-visible:ring-2 focus-visible:ring-ring",
        highlighted ? "bg-menu-hover" : "hover:bg-menu-hover",
        className,
      )}
      {...props}
    >
      {children}
    </Pressable>
  );
}

export interface SearchableComboboxPanelProps {
  query: string;
  itemCount: number;
  searchLabel: string;
  searchPlaceholder: string;
  searchInputTestId?: string;
  clearSearchLabel?: string;
  listboxLabel: string;
  listboxClassName?: string;
  emptyState: ReactNode;
  footer?: ReactNode;
  inputRef?: Ref<HTMLInputElement>;
  inputAriaProps: SearchableComboboxAriaInputProps;
  listboxAriaProps: SearchableComboboxAriaListboxProps;
  onSearchChange: (nextQuery: string) => void;
  onClearSearch?: () => void;
  onKeyDown: KeyboardEventHandler<HTMLInputElement>;
  onCompositionStart?: CompositionEventHandler<HTMLInputElement>;
  onCompositionEnd?: CompositionEventHandler<HTMLInputElement>;
  children: ReactNode;
}

// Renders the unportaled combobox search input, semantic listbox, empty notice, and optional footer.
export function SearchableComboboxPanel({
  query,
  itemCount,
  searchLabel,
  searchPlaceholder,
  searchInputTestId,
  clearSearchLabel,
  listboxLabel,
  listboxClassName,
  emptyState,
  footer,
  inputRef,
  inputAriaProps,
  listboxAriaProps,
  onSearchChange,
  onClearSearch,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  children,
}: SearchableComboboxPanelProps) {
  return (
    <>
      <div className="border-b border-border-subtle p-1.5">
        <AppInputGroup className="h-8 rounded-lg">
          <InputGroupAddon align="inline-start">
            <Search
              aria-hidden="true"
              className="size-3.5 text-subtle-foreground"
            />
          </InputGroupAddon>
          <AppInputGroupInput
            ref={inputRef}
            type="text"
            spellCheck={false}
            autoComplete="off"
            value={query}
            data-testid={searchInputTestId}
            aria-label={searchLabel}
            placeholder={searchPlaceholder}
            onChange={(event) => onSearchChange(event.target.value)}
            onKeyDown={onKeyDown}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            className="text-sm"
            {...inputAriaProps}
          />
          {onClearSearch && clearSearchLabel && query.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                size="icon-xs"
                aria-label={clearSearchLabel}
                onClick={onClearSearch}
              >
                <X className="size-3" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      {itemCount === 0 ? (
        <div className="p-1">{emptyState}</div>
      ) : (
        <div
          id={listboxAriaProps.id}
          role="listbox"
          aria-label={listboxLabel}
          className={cn(
            "flex max-h-60 flex-col gap-0.5 overflow-y-auto p-1",
            listboxClassName,
          )}
        >
          {children}
        </div>
      )}

      {footer}
    </>
  );
}

export interface SearchableComboboxPopoverProps
  extends SearchableComboboxPanelProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactElement;
  triggerChildren: ReactNode;
  popoverTestId?: string;
  popoverClassName?: string;
  align?: ComponentProps<typeof AppPopoverContent>["align"];
  side?: ComponentProps<typeof AppPopoverContent>["side"];
  sideOffset?: ComponentProps<typeof AppPopoverContent>["sideOffset"];
}

// Renders a complete trigger-and-popover searchable combobox with WAI-ARIA listbox wiring.
export function SearchableComboboxPopover({
  open,
  onOpenChange,
  trigger,
  triggerChildren,
  popoverTestId,
  popoverClassName,
  align = "start",
  side = "bottom",
  sideOffset = 6,
  ...panelProps
}: SearchableComboboxPopoverProps) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger render={trigger}>{triggerChildren}</PopoverTrigger>
      <AppPopoverContent
        align={align}
        side={side}
        sideOffset={sideOffset}
        data-testid={popoverTestId}
        className={cn(
          "overflow-hidden rounded-xl border border-border bg-menu p-0 shadow-md",
          popoverClassName,
        )}
      >
        <SearchableComboboxPanel {...panelProps} />
      </AppPopoverContent>
    </Popover>
  );
}
