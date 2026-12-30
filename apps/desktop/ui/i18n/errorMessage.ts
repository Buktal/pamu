/**
 * Localized IPC command failure and unknown-rejection formatting helpers.
 * Lives in `ui/i18n/` so `ui/lib/` and `ui/state/` stay strictly independent of domain locale aggregation.
 */

import type { CommandFailureCode } from "@pamu/contracts";
import {
  getCommandFailureCode,
  getCommandFailureErrorId,
  isCommandFailure,
  isCommandFailureEnvelope,
} from "@/agent/errors";
import i18n, { isTranslationKey } from "./runtime";

export interface FormattedCommandFailure {
  message: string | null;
  detail: string | null;
  errorId: string | null;
  code: CommandFailureCode | null;
}

// Resolves a stable `CommandFailureCode` to localized text, falling back to `fallbackDetail` if untranslated.
export function resolveCommandFailureMessage(
  code: CommandFailureCode | null,
  fallbackDetail?: string | null,
): string | null {
  const fallback = fallbackDetail?.trim() ?? "";
  if (code !== null) {
    const i18nKey = `errors.codes.${code}`;
    const localized = isTranslationKey(i18nKey)
      ? String(i18n.t(i18nKey)).trim()
      : "";
    if (localized.length > 0) {
      return localized;
    }
  }
  return fallback.length > 0 ? fallback : null;
}

// Resolves a structured `CommandFailure` or unknown rejection into localized summary, optional detail, Error ID, and code.
export function formatCommandFailureParts(
  error: unknown,
): FormattedCommandFailure {
  const code = getCommandFailureCode(error);
  const errorId = getCommandFailureErrorId(error);

  if (code !== null) {
    const detail =
      isCommandFailure(error) || isCommandFailureEnvelope(error)
        ? error.detail?.trim() || null
        : null;
    return {
      message: resolveCommandFailureMessage(code, detail),
      detail,
      errorId,
      code,
    };
  }

  if (typeof error === "string" && error.trim().length > 0) {
    return { message: error.trim(), detail: null, errorId: null, code: null };
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return {
      message: error.message.trim(),
      detail: null,
      errorId: null,
      code: null,
    };
  }
  return { message: null, detail: null, errorId: null, code: null };
}

// Extracts a localized user-displayable message (including optional distinct detail and Pamu Error ID).
export function extractErrorMessage(error: unknown): string | null {
  const { message, detail, errorId } = formatCommandFailureParts(error);
  if (!message) return null;
  const combined =
    detail && detail !== message ? `${message}\n${detail}` : message;
  if (errorId) {
    return String(i18n.t("errors.withErrorId", { message: combined, errorId }));
  }
  return combined;
}
