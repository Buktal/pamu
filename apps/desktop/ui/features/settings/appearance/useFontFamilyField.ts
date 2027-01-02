/**
 * Stateful field controller for custom font-family text inputs.
 * Keeps keystrokes local to avoid terminal/layout flicker, committing normalized values strictly
 * on Enter (outside CJK IME composition) or blur, reverting on Escape, and validating allowlists.
 */

import { useCallback, useEffect, useState } from "react";
import { isImeComposing } from "@/lib/shortcuts";
import { normalizeFontFamilyInput } from "@/lib/theme";

type FontFamilyFieldError = "too_long" | "invalid_chars" | null;

interface UseFontFamilyFieldOptions {
  value: string | null;
  onCommit: (next: string | null) => unknown;
}

export interface UseFontFamilyFieldResult {
  draft: string;
  errorKey: FontFamilyFieldError;
  handleChange: (nextDraft: string) => void;
  handleBlur: () => void;
  handleKeyDown: (
    event: Pick<KeyboardEvent, "key" | "isComposing" | "keyCode"> & {
      preventDefault: () => void;
    },
  ) => void;
  handleReset: () => void;
}

// Coordinates draft editing, Enter/blur commit, Escape revert, IME safety, and validation errors.
export function useFontFamilyField({
  value,
  onCommit,
}: UseFontFamilyFieldOptions): UseFontFamilyFieldResult {
  const [draft, setDraft] = useState(value ?? "");
  const [errorKey, setErrorKey] = useState<FontFamilyFieldError>(null);

  useEffect(() => {
    setDraft(value ?? "");
    setErrorKey(null);
  }, [value]);

  const commitDraft = useCallback(() => {
    const result = normalizeFontFamilyInput(draft);
    if (!result.valid) {
      setErrorKey(result.reason);
      return;
    }
    setErrorKey(null);
    setDraft(result.value ?? "");
    if (result.value !== value) {
      void onCommit(result.value);
    }
  }, [draft, onCommit, value]);

  const handleChange = useCallback((nextDraft: string) => {
    setDraft(nextDraft);
    setErrorKey(null);
  }, []);

  const handleKeyDown = useCallback(
    (
      event: Pick<KeyboardEvent, "key" | "isComposing" | "keyCode"> & {
        preventDefault: () => void;
      },
    ) => {
      if (isImeComposing(event)) return;
      if (event.key === "Enter") {
        event.preventDefault();
        commitDraft();
      } else if (event.key === "Escape") {
        event.preventDefault();
        setErrorKey(null);
        setDraft(value ?? "");
      }
    },
    [commitDraft, value],
  );

  const handleReset = useCallback(() => {
    setErrorKey(null);
    setDraft("");
    void onCommit(null);
  }, [onCommit]);

  return {
    draft,
    errorKey,
    handleChange,
    handleBlur: commitDraft,
    handleKeyDown,
    handleReset,
  };
}
