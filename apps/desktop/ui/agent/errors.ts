/**
 * Structured IPC failure error type and single-point decoder for the `ui/agent/` transport boundary.
 * Normalizes desktop host `CommandFailureEnvelope` payloads once into typed `CommandFailure` errors
 * so UI features branch solely on `CommandFailureCode` and never match backend error strings.
 */
import {
  COMMAND_FAILURE_CODES,
  type CommandFailureCode,
  type CommandFailureEnvelope,
} from "@pamu/contracts";
import { z } from "zod";

const CommandFailureCodeSchema = z.enum(COMMAND_FAILURE_CODES);

const CommandFailureEnvelopeSchema = z.object({
  code: CommandFailureCodeSchema,
  errorId: z.string(),
  detail: z.string().nullable(),
});

/**
 * Typed error thrown by the `ui/agent/` transport boundary for every rejected host IPC command.
 * Carries a stable `CommandFailureCode`, optional Pamu Error ID (`errorId`), and optional
 * redacted, bounded diagnostic `detail` text.
 */
export class CommandFailure extends Error {
  readonly code: CommandFailureCode;
  readonly errorId: string | null;
  readonly detail: string | null;

  // Initializes a structured command failure with its stable code, optional Error ID, and optional detail.
  constructor(params: {
    code: CommandFailureCode;
    errorId?: string | null;
    detail?: string | null;
    message?: string;
  }) {
    const normalizedDetail = normalizeOptionalText(params.detail);
    super(params.message?.trim() || normalizedDetail || params.code);
    this.name = "CommandFailure";
    this.code = params.code;
    this.errorId = normalizeOptionalText(params.errorId);
    this.detail = normalizedDetail;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// Normalizes an optional wire string to trimmed non-empty text or null.
function normalizeOptionalText(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Validates that an unknown value matches a Rust-exported `CommandFailureCode`.
export function isCommandFailureCode(
  value: unknown,
): value is CommandFailureCode {
  return CommandFailureCodeSchema.safeParse(value).success;
}

// Validates that an unknown rejection payload conforms to `CommandFailureEnvelope`,
// whose host-assigned `errorId` is always present.
export function isCommandFailureEnvelope(
  value: unknown,
): value is CommandFailureEnvelope {
  return CommandFailureEnvelopeSchema.safeParse(value).success;
}

// Checks whether an unknown thrown value is already a decoded `CommandFailure`.
export function isCommandFailure(error: unknown): error is CommandFailure {
  return error instanceof CommandFailure;
}

// Reads the stable `CommandFailureCode` from a `CommandFailure` or raw `CommandFailureEnvelope`, if present.
export function getCommandFailureCode(
  error: unknown,
): CommandFailureCode | null {
  if (error instanceof CommandFailure) return error.code;
  if (isCommandFailureEnvelope(error)) return error.code;
  return null;
}

// Checks whether an unknown error carries one of the specified `CommandFailureCode` values.
export function hasCommandFailureCode(
  error: unknown,
  ...codes: readonly CommandFailureCode[]
): boolean {
  const code = getCommandFailureCode(error);
  return code !== null && codes.includes(code);
}

// Reads the correlated `Pamu 错误编号` (`errorId`) from a `CommandFailure` or raw envelope, if present.
export function getCommandFailureErrorId(error: unknown): string | null {
  if (error instanceof CommandFailure) return error.errorId;
  if (isCommandFailureEnvelope(error)) {
    return normalizeOptionalText(error.errorId);
  }
  return null;
}

// Decodes an arbitrary Tauri IPC rejection once at the transport boundary into a `CommandFailure`.
export function decodeCommandFailure(error: unknown): CommandFailure {
  if (error instanceof CommandFailure) {
    return error;
  }
  if (isCommandFailureEnvelope(error)) {
    return new CommandFailure({
      code: error.code,
      errorId: error.errorId,
      detail: error.detail,
    });
  }
  if (typeof error === "string") {
    const trimmed = error.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isCommandFailureEnvelope(parsed)) {
          return new CommandFailure({
            code: parsed.code,
            errorId: parsed.errorId,
            detail: parsed.detail,
          });
        }
      } catch {
        // Fall through to plain-string unknown_failure wrapping.
      }
    }
    return new CommandFailure({
      code: "unknown_failure",
      errorId: null,
      detail: trimmed || null,
      message: trimmed,
    });
  }
  if (error instanceof Error) {
    const trimmed = error.message.trim();
    return new CommandFailure({
      code: "unknown_failure",
      errorId: null,
      detail: trimmed || null,
      message: trimmed,
    });
  }
  return new CommandFailure({
    code: "unknown_failure",
    errorId: null,
    detail: null,
    message: "",
  });
}
