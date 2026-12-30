/**
 * Pure interaction models for approvals, multi-question forms, duplicate-click guards,
 * stale-request classification, and Escape-to-stop gating.
 * Runtime error summary constants are imported from `@/agent/client` (mirrored from `core/src/error.rs`).
 */

import type {
  InteractionOption,
  InteractionReply,
  Question,
  QuestionAnswer,
} from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { hasCommandFailureCode } from "@/agent/errors";
import { MAX_CACHED_THREADS } from "@/lib/utils";

/** Upper bound on in-memory multi-question form drafts retained across thread switches. */
export const MAX_CACHED_INTERACTION_DRAFTS = MAX_CACHED_THREADS;

/** Maximum visible characters for inline approval target summaries before truncating with ellipsis. */
const APPROVAL_TARGET_MAX_CHARS = 220;

export type ApprovalImpactKind =
  "command" | "write" | "read" | "network" | "tool";

export type ApprovalOptionTone = "approve" | "deny" | "neutral";

export interface ApprovalSummary {
  toolName: string;
  impactKind: ApprovalImpactKind;
  targetSummary: string | null;
  reason: string | null;
  rawDetail: string;
  isStructuredJson: boolean;
}

export interface QuestionAnswerDraft {
  mode: "choices" | "text";
  optionIds: string[];
  text: string;
}

export type QuestionRequestDraft = Record<string, QuestionAnswerDraft>;

// Truncates long single-line target previews cleanly while keeping rawDetail intact.
function truncateSummary(value: string, maxChars: number): string {
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 1).trimEnd()}…`;
}

// Extracts the first non-empty string field from a parsed JSON object.
function pickStringField(
  record: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return null;
}

// Attempts to parse a JSON object payload from an approval detail string.
function tryParseJsonRecord(detail: string): Record<string, unknown> | null {
  const trimmed = detail.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      !Array.isArray(parsed)
    ) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Plain-text details that happen to begin with braces fall back cleanly.
  }
  return null;
}

// Classifies an approval tool title into a semantic impact category without shadowing network or read tools.
function classifyImpactKind(
  title: string,
  parsed: Record<string, unknown> | null,
): ApprovalImpactKind {
  const lower = title.trim().toLowerCase();
  if (
    lower === "bash" ||
    lower === "shell" ||
    lower === "execute" ||
    lower.includes("command") ||
    lower.includes("命令") ||
    (parsed !== null && typeof parsed.command === "string")
  ) {
    return "command";
  }
  if (
    lower === "webfetch" ||
    lower === "websearch" ||
    lower.includes("http") ||
    lower.includes("web") ||
    (parsed !== null && typeof parsed.url === "string")
  ) {
    return "network";
  }
  if (
    lower === "read" ||
    lower === "glob" ||
    lower === "grep" ||
    lower === "ls" ||
    lower.startsWith("read_") ||
    lower.includes("readfile") ||
    lower.includes("search")
  ) {
    return "read";
  }
  if (
    lower === "write" ||
    lower === "edit" ||
    lower === "multiedit" ||
    lower === "notebookedit" ||
    lower.includes("write") ||
    lower.includes("edit") ||
    lower.includes("文件修改") ||
    (parsed !== null &&
      (typeof parsed.new_string === "string" ||
        typeof parsed.content === "string" ||
        typeof parsed.grantRoot === "string"))
  ) {
    return "write";
  }
  return "tool";
}

// Parses provider-agnostic approval title and detail into a readable target/impact summary without losing raw details.
export function summarizeApprovalRequest(
  title: string,
  detail: string,
): ApprovalSummary {
  const toolName = title.trim() || "Tool";
  const rawDetail = detail.trim();
  const parsed = tryParseJsonRecord(rawDetail);
  const impactKind = classifyImpactKind(toolName, parsed);

  if (parsed) {
    const targetRaw =
      pickStringField(parsed, [
        "command",
        "file_path",
        "filePath",
        "path",
        "grantRoot",
        "url",
        "pattern",
        "query",
      ]) ?? null;
    const reasonRaw = pickStringField(parsed, ["description", "reason"]);
    return {
      toolName,
      impactKind,
      targetSummary: targetRaw
        ? truncateSummary(targetRaw, APPROVAL_TARGET_MAX_CHARS)
        : null,
      reason: reasonRaw
        ? truncateSummary(reasonRaw, APPROVAL_TARGET_MAX_CHARS)
        : null,
      rawDetail,
      isStructuredJson: true,
    };
  }

  if (rawDetail.length === 0) {
    return {
      toolName,
      impactKind,
      targetSummary: null,
      reason: null,
      rawDetail: "",
      isStructuredJson: false,
    };
  }

  const lines = rawDetail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length >= 2) {
    return {
      toolName,
      impactKind,
      targetSummary: truncateSummary(lines[1] ?? "", APPROVAL_TARGET_MAX_CHARS),
      reason: truncateSummary(lines[0] ?? "", APPROVAL_TARGET_MAX_CHARS),
      rawDetail,
      isStructuredJson: false,
    };
  }

  return {
    toolName,
    impactKind,
    targetSummary: truncateSummary(
      lines[0] ?? rawDetail,
      APPROVAL_TARGET_MAX_CHARS,
    ),
    reason: null,
    rawDetail,
    isStructuredJson: false,
  };
}

// Classifies an approval option for button emphasis while never altering its verbatim option.id.
export function classifyApprovalOptionTone(
  option: InteractionOption,
): ApprovalOptionTone {
  const token = `${option.id} ${option.label}`.toLowerCase();
  if (
    token.includes("deny") ||
    token.includes("reject") ||
    token.includes("decline") ||
    token.includes("cancel") ||
    token.includes("拒绝") ||
    token.includes("取消")
  ) {
    return "deny";
  }
  if (
    token.includes("allow") ||
    token.includes("accept") ||
    token.includes("approve") ||
    token.includes("允许") ||
    token.includes("同意")
  ) {
    return "approve";
  }
  return "neutral";
}

// Extracts a single-line command pattern suitable for saving as a workspace allow/deny rule.
export function extractCommandRulePattern(
  title: string,
  detail: string,
): string | null {
  const summary = summarizeApprovalRequest(title, detail);
  if (summary.impactKind !== "command") return null;
  const parsed = tryParseJsonRecord(summary.rawDetail);
  let candidate: string | null = null;
  if (parsed && typeof parsed.command === "string") {
    candidate = parsed.command.trim();
  } else if (summary.rawDetail.length > 0) {
    const lines = summary.rawDetail
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    candidate = (lines.length >= 2 ? lines[1] : lines[0]) ?? null;
  }
  if (!candidate) return null;
  // Multi-line scripts cannot be saved as a single-line command rule pattern.
  if (/[\r\n]/.test(candidate)) return null;
  return candidate;
}

const EXACT_ALLOW_ONCE_OPTION_IDS = [
  "allow",
  "accept",
  "once",
  "turn",
  "allow_once",
  "allow-once",
  "approve_once",
  "approve-once",
  "yes",
] as const;

const EXACT_DENY_OPTION_IDS = [
  "deny",
  "decline",
  "reject",
  "reject_once",
  "reject-once",
  "cancel",
  "no",
] as const;

// Selects the provider's safe allow-once option ID (never session/always) for one-click rule approval.
export function selectAllowOnceOptionId(
  options: readonly InteractionOption[],
): string | null {
  for (const candidate of EXACT_ALLOW_ONCE_OPTION_IDS) {
    const match = options.find(
      (option) => option.id.trim().toLowerCase() === candidate,
    );
    if (match) return match.id;
  }
  const fallback = options.find((option) => {
    const token = `${option.id} ${option.label}`.toLowerCase();
    const isPositive =
      token.includes("allow") ||
      token.includes("accept") ||
      token.includes("approve") ||
      token.includes("once") ||
      token.includes("允许") ||
      token.includes("同意");
    const isPersistentOrNegative =
      token.includes("session") ||
      token.includes("always") ||
      token.includes("forever") ||
      token.includes("permanent") ||
      token.includes("deny") ||
      token.includes("reject") ||
      token.includes("decline") ||
      token.includes("cancel") ||
      token.includes("始终") ||
      token.includes("永久") ||
      token.includes("拒绝");
    return isPositive && !isPersistentOrNegative;
  });
  return fallback?.id ?? null;
}

// Selects the provider's deny/reject option ID for one-click rule denial, or null for Dismiss fallback.
export function selectDenyOptionId(
  options: readonly InteractionOption[],
): string | null {
  for (const candidate of EXACT_DENY_OPTION_IDS) {
    const match = options.find(
      (option) => option.id.trim().toLowerCase() === candidate,
    );
    if (match) return match.id;
  }
  const fallback = options.find((option) => {
    const token = `${option.id} ${option.label}`.toLowerCase();
    const isNegative =
      token.includes("deny") ||
      token.includes("reject") ||
      token.includes("decline") ||
      token.includes("cancel") ||
      token.includes("拒绝") ||
      token.includes("取消");
    const isPositive =
      token.includes("allow") ||
      token.includes("accept") ||
      token.includes("approve");
    return isNegative && !isPositive;
  });
  return fallback?.id ?? null;
}

// Creates an empty per-question draft structure matching a Question's allowed input mode.
export function createEmptyQuestionAnswer(
  question: Question,
): QuestionAnswerDraft {
  return {
    mode: question.options.length > 0 ? "choices" : "text",
    optionIds: [],
    text: "",
  };
}

// Toggles an option selection for single-select or multi-select questions and clears any custom text mode cleanly.
export function toggleQuestionOption(
  question: Question,
  current: QuestionAnswerDraft | undefined,
  optionId: string,
): QuestionAnswerDraft {
  const base = current ?? createEmptyQuestionAnswer(question);
  // Leaving custom text mode starts a clean option selection so hidden prior selections never resurrect.
  const activeOptionIds = base.mode === "choices" ? base.optionIds : [];
  if (!question.multiple) {
    return {
      mode: "choices",
      optionIds: [optionId],
      text: "",
    };
  }
  const exists = activeOptionIds.includes(optionId);
  const nextOptionIds = exists
    ? activeOptionIds.filter((id) => id !== optionId)
    : [...activeOptionIds, optionId];
  return {
    mode: "choices",
    optionIds: nextOptionIds,
    text: "",
  };
}

// Updates the custom free-text field for a question, switching cleanly between text mode and choice mode.
export function updateQuestionText(
  question: Question,
  current: QuestionAnswerDraft | undefined,
  text: string,
): QuestionAnswerDraft {
  const base = current ?? createEmptyQuestionAnswer(question);
  const hasText = text.trim().length > 0;
  if (hasText || question.options.length === 0) {
    return {
      mode: "text",
      optionIds: [],
      text,
    };
  }
  return {
    mode: "choices",
    optionIds: base.mode === "choices" ? base.optionIds : [],
    text,
  };
}

export interface QuestionValidationIssue {
  key:
    | "thread.questionValidationInteger"
    | "thread.questionValidationNumber"
    | "thread.questionValidationMinValue"
    | "thread.questionValidationMaxValue"
    | "thread.questionValidationMinItems"
    | "thread.questionValidationMaxItems";
  params?: Record<string, number>;
}

const STRICT_INTEGER_RE = /^[+-]?\d+$/;

// Returns whether a question's draft currently contains no user-entered answer.
function isQuestionDraftEmpty(draft: QuestionAnswerDraft | undefined): boolean {
  if (!draft) return true;
  if (draft.mode === "text") return draft.text.trim().length === 0;
  return draft.optionIds.length === 0;
}

// Validates non-empty user input against typed numeric and multi-select count constraints.
export function validateQuestionDraft(
  question: Question,
  draft: QuestionAnswerDraft | undefined,
): QuestionValidationIssue | null {
  if (!draft || isQuestionDraftEmpty(draft)) return null;
  if (draft.mode === "text") {
    const trimmed = draft.text.trim();
    const format = question.textFormat ?? "text";
    if (format === "integer") {
      if (!STRICT_INTEGER_RE.test(trimmed)) {
        return { key: "thread.questionValidationInteger" };
      }
      const parsed = Number(trimmed);
      if (!Number.isSafeInteger(parsed)) {
        return { key: "thread.questionValidationInteger" };
      }
      if (
        question.minValue !== null &&
        question.minValue !== undefined &&
        parsed < question.minValue
      ) {
        return {
          key: "thread.questionValidationMinValue",
          params: { min: question.minValue },
        };
      }
      if (
        question.maxValue !== null &&
        question.maxValue !== undefined &&
        parsed > question.maxValue
      ) {
        return {
          key: "thread.questionValidationMaxValue",
          params: { max: question.maxValue },
        };
      }
    } else if (format === "number") {
      const parsed = Number(trimmed);
      if (!Number.isFinite(parsed)) {
        return { key: "thread.questionValidationNumber" };
      }
      if (
        question.minValue !== null &&
        question.minValue !== undefined &&
        parsed < question.minValue
      ) {
        return {
          key: "thread.questionValidationMinValue",
          params: { min: question.minValue },
        };
      }
      if (
        question.maxValue !== null &&
        question.maxValue !== undefined &&
        parsed > question.maxValue
      ) {
        return {
          key: "thread.questionValidationMaxValue",
          params: { max: question.maxValue },
        };
      }
    }
    return null;
  }

  const uniqueCount = new Set(draft.optionIds).size;
  if (
    question.minItems !== null &&
    question.minItems !== undefined &&
    uniqueCount < question.minItems
  ) {
    return {
      key: "thread.questionValidationMinItems",
      params: { min: question.minItems },
    };
  }
  if (
    question.maxItems !== null &&
    question.maxItems !== undefined &&
    uniqueCount > question.maxItems
  ) {
    return {
      key: "thread.questionValidationMaxItems",
      params: { max: question.maxItems },
    };
  }
  return null;
}

// Validates one question's draft against the exact contract enforced by Rust Interaction::accepts.
export function isQuestionAnswered(
  question: Question,
  draft: QuestionAnswerDraft | undefined,
): boolean {
  if (isQuestionDraftEmpty(draft)) {
    return !question.required;
  }
  if (!draft || validateQuestionDraft(question, draft) !== null) return false;
  if (draft.mode === "text") {
    return question.allowsText && draft.text.trim().length > 0;
  }
  if (!question.multiple && draft.optionIds.length !== 1) return false;
  const validIds = new Set(question.options.map((option) => option.id));
  return draft.optionIds.every((id) => validIds.has(id));
}

// Counts how many questions in a request currently have valid answers (or are optional and cleanly left blank).
export function countAnsweredQuestions(
  questions: readonly Question[],
  drafts: QuestionRequestDraft | undefined,
): number {
  let count = 0;
  for (const question of questions) {
    if (isQuestionAnswered(question, drafts?.[question.id])) {
      count += 1;
    }
  }
  return count;
}

// Checks whether every question in a request has a valid answer ready for submission.
export function areAllQuestionsAnswered(
  questions: readonly Question[],
  drafts: QuestionRequestDraft | undefined,
): boolean {
  return (
    questions.length > 0 &&
    countAnsweredQuestions(questions, drafts) === questions.length
  );
}

// Builds a validated InteractionReply::Answer preserving verbatim IDs while omitting empty optional fields.
export function buildQuestionInteractionReply(
  questions: readonly Question[],
  drafts: QuestionRequestDraft | undefined,
): InteractionReply | null {
  if (!areAllQuestionsAnswered(questions, drafts)) {
    return null;
  }
  const answers: Record<string, QuestionAnswer> = {};
  for (const question of questions) {
    const draft = drafts?.[question.id];
    if (isQuestionDraftEmpty(draft)) {
      if (!question.required) continue;
      return null;
    }
    if (!draft) return null;
    if (draft.mode === "text") {
      answers[question.id] = { type: "text", text: draft.text.trim() };
    } else {
      answers[question.id] = {
        type: "choices",
        optionIds: [...draft.optionIds],
      };
    }
  }
  return { type: "answer", answers };
}

// Detects whether a runtime error represents an already-closed or expired interaction request.
export function isStaleInteractionError(error: unknown): boolean {
  return hasCommandFailureCode(error, "request_closed");
}

/**
 * Bounded per-request submission lock preventing duplicate agent_respond IPC calls from rapid clicks.
 */
export class InteractionResponseGuard {
  private readonly inFlight: LRUCache<string, true>;

  // Initializes the bounded in-flight guard with an explicit upper entry limit.
  constructor(maxEntries: number = MAX_CACHED_INTERACTION_DRAFTS) {
    this.inFlight = new LRUCache({ max: Math.max(1, maxEntries) });
  }

  // Acquires the in-flight lock for requestId; returns false if a response is already pending.
  begin(requestId: string): boolean {
    if (this.inFlight.has(requestId)) return false;
    this.inFlight.set(requestId, true);
    return true;
  }

  // Releases the in-flight lock after the IPC promise settles.
  finish(requestId: string): void {
    this.inFlight.delete(requestId);
  }

  // Checks whether a reply for requestId is currently in flight.
  isPending(requestId: string): boolean {
    return this.inFlight.has(requestId);
  }

  // Returns the current number of tracked in-flight locks (for boundary tests).
  size(): number {
    return this.inFlight.size;
  }
}
