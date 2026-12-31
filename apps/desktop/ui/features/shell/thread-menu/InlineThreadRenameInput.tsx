/**
 * Shared inline thread rename input rendered by sidebar rows and the TitleBar.
 * Applies consistent title length bounds, ARIA attributes, error border styling,
 * and CJK IME composition event bindings while letting each surface specify sizing classes.
 */

import { MAX_THREAD_TITLE_CHARS } from "@pamu/contracts";
import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { Input } from "@/components/ui/input";
import type { InlineThreadRenameInputBindings } from "./useInlineThreadRename";

interface InlineThreadRenameInputProps extends InlineThreadRenameInputBindings {
  className?: string;
  testId?: string;
}

// Renders the shared inline thread rename input with IME guards and error state styling.
export function InlineThreadRenameInput({
  inputRef,
  draftTitle,
  savingRename,
  hasError,
  onChangeTitle,
  onCompositionStart,
  onCompositionEnd,
  onFocus,
  onKeyDown,
  onBlur,
  className,
  testId,
}: InlineThreadRenameInputProps) {
  const { t } = useTranslation();
  return (
    <Input
      ref={inputRef}
      type="text"
      data-testid={testId}
      value={draftTitle}
      maxLength={MAX_THREAD_TITLE_CHARS + 20}
      disabled={savingRename}
      aria-label={t("sidebar.renameInputLabel")}
      aria-invalid={hasError}
      onChange={(event) => onChangeTitle(event.target.value)}
      onCompositionStart={onCompositionStart}
      onCompositionEnd={onCompositionEnd}
      onFocus={onFocus}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
      className={cn(
        "rounded-md border bg-input px-2 text-base text-foreground md:text-base focus-visible:ring-1",
        className,
        hasError
          ? "border-destructive focus-visible:ring-destructive"
          : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
      )}
    />
  );
}
