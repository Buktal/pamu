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

const COMMAND_FAILURE_CODE_SET: ReadonlySet<string> = new Set(
  COMMAND_FAILURE_CODES,
);

const CommandFailureCodeSchema = z.enum(COMMAND_FAILURE_CODES);

const CommandFailureEnvelopeSchema = z.object({
  code: CommandFailureCodeSchema,
  errorId: z.string(),
  message: z.string(),
});

/**
 * Typed error thrown by the `ui/agent/` transport boundary for every rejected host IPC command.
 * Carries a stable `CommandFailureCode`, optional `Pamu 错误编号` (`errorId`), and sanitized fallback text.
 */
export class CommandFailure extends Error {
  readonly code: CommandFailureCode;
  readonly errorId: string | null;

  // Initializes a structured command failure with its stable code, optional Error ID, and fallback copy.
  constructor(params: {
    code: CommandFailureCode;
    errorId?: string | null;
    message: string;
  }) {
    super(params.message);
    this.name = "CommandFailure";
    this.code = params.code;
    this.errorId = normalizeErrorId(params.errorId);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

// Normalizes an optional wire Error ID string to trimmed non-empty text or null.
function normalizeErrorId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

// Validates that an unknown value matches a Rust-exported `CommandFailureCode`.
export function isCommandFailureCode(
  value: unknown,
): value is CommandFailureCode {
  return typeof value === "string" && COMMAND_FAILURE_CODE_SET.has(value);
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
    return normalizeErrorId(error.errorId);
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
      message: error.message.trim(),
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
            message: parsed.message.trim(),
          });
        }
      } catch {
        // Fall through to plain-string unknown_failure wrapping.
      }
    }
    return new CommandFailure({
      code: "unknown_failure",
      errorId: null,
      message: trimmed,
    });
  }
  if (error instanceof Error) {
    return new CommandFailure({
      code: "unknown_failure",
      errorId: null,
      message: error.message.trim(),
    });
  }
  return new CommandFailure({
    code: "unknown_failure",
    errorId: null,
    message: "",
  });
}
