/**
 * Shared floating find-in-view search bar chrome for terminal and thread views.
 * Owns focus-and-select management, CJK IME composition guards, Enter/Shift+Enter
 * and Escape keyboard handling, and the semantic `<search>` landmark with Prev/Next/Close controls.
 */

import { cn } from "cn";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
} from "react";
import { Button } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { Separator } from "@/components/ui/separator";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";

export interface FloatingSearchBarProps {
  query: string;
  focusNonce: number;
  canStep: boolean;
  stopEnterPropagation?: boolean;
  ariaLabel: string;
  placeholder: string;
  prevLabel: string;
  nextLabel: string;
  closeLabel: string;
  inputRef?: RefObject<HTMLInputElement | null>;
  inputInvalid?: boolean;
  testIdPrefix?: string;
  className?: string;
  rowClassName?: string;
  inputClassName?: string;
  children?: ReactNode;
  footer?: ReactNode;
  onQueryChange: (nextQuery: string) => void;
  onCompositionChange?: (composing: boolean) => void;
  onNext: () => void;
  onPrev: () => void;
  onClose: () => void;
}

// Shared floating search bar with IME-safe keyboard stepping, extensible middle controls, and optional footer slot.
export function FloatingSearchBar({
  query,
  focusNonce,
  canStep,
  stopEnterPropagation = false,
  ariaLabel,
  placeholder,
  prevLabel,
  nextLabel,
  closeLabel,
  inputRef,
  inputInvalid,
  testIdPrefix,
  className,
  rowClassName,
  inputClassName,
  children,
  footer,
  onQueryChange,
  onCompositionChange,
  onNext,
  onPrev,
  onClose,
}: FloatingSearchBarProps) {
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedInputRef = inputRef ?? internalInputRef;
  const imeGuardRef = useRef(createImeCompositionGuard());

  // Focuses and selects the input whenever the search bar opens or Mod+F is pressed again.
  useEffect(() => {
    if (focusNonce <= 0) return;
    const node = resolvedInputRef.current;
    if (!node) return;
    node.focus();
    node.select();
  }, [focusNonce, resolvedInputRef]);

  // Handles Enter/Shift+Enter stepping and Escape dismissal while yielding cleanly to CJK IME composition.
  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      if (imeGuardRef.current.isComposingOrRecentlyEnded()) return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      if (isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)) return;
      event.preventDefault();
      if (stopEnterPropagation) {
        event.stopPropagation();
      }
      if (!canStep) return;
      if (event.shiftKey) {
        onPrev();
      } else {
        onNext();
      }
    }
  };

  return (
    <search
      data-testid={testIdPrefix ? `${testIdPrefix}-bar` : undefined}
      aria-label={ariaLabel}
      className={cn(
        "flex flex-col rounded-xl border border-border bg-popover text-popover-foreground shadow-md focus-within:border-border-hover focus-within:ring-2 focus-within:ring-ring/50",
        className,
      )}
    >
      <div className={cn("flex items-center", rowClassName)}>
        <Search className="size-3.5 shrink-0 text-subtle-foreground" />
        <Input
          ref={resolvedInputRef}
          type="text"
          data-testid={testIdPrefix ? `${testIdPrefix}-input` : undefined}
          value={query}
          onCompositionStart={() => {
            imeGuardRef.current.onCompositionStart();
            onCompositionChange?.(true);
          }}
          onCompositionEnd={(event) => {
            imeGuardRef.current.onCompositionEnd();
            onQueryChange(event.currentTarget.value);
            onCompositionChange?.(false);
          }}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={inputInvalid}
          className={cn(
            "h-7 border-0 bg-transparent text-sm text-foreground shadow-none placeholder:text-subtle-foreground focus-visible:ring-0 dark:bg-transparent",
            inputClassName,
          )}
        />

        {children}

        <Separator orientation="vertical" className="h-4 bg-border-subtle" />

        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={testIdPrefix ? `${testIdPrefix}-prev` : undefined}
          disabled={!canStep}
          aria-label={prevLabel}
          onClick={onPrev}
          className="text-muted-foreground hover:text-foreground"
        >
          <ChevronUp />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={testIdPrefix ? `${testIdPrefix}-next` : undefined}
          disabled={!canStep}
          aria-label={nextLabel}
          onClick={onNext}
          className="text-muted-foreground hover:text-foreground"
        >
          <ChevronDown />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-testid={testIdPrefix ? `${testIdPrefix}-close` : undefined}
          aria-label={closeLabel}
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground"
        >
          <X />
        </Button>
      </div>

      {footer}
    </search>
  );
}
