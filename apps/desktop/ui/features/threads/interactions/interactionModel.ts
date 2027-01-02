/**
 * Pure interaction models for approvals, multi-question forms, duplicate-click guards,
 * stale-request classification, and Escape-to-stop gating.
 * Runtime error codes mirror `core/runtime/src/host_contracts/errors.rs` and command-rule
 * extraction/option selection mirror `core/runtime/src/runtime/command_rules/mod.rs`.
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

export {
  shouldEscapeDismissApproval,
  shouldFocusApprovalCardOnMount,
} from "./approvalKeyboard";
export { hasUnsafeShellSyntaxForAllowRule } from "./commandRuleSafety";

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

// Mirrors `APPROVAL_COMMAND_JSON_KEYS` in `core/provider-api/src/tools.rs`.
const APPROVAL_COMMAND_JSON_KEYS = [
  "command",
  "CommandLine",
  "command_line",
  "commandLine",
  "cmd",
] as const;

// Classifies an approval request title and parsed JSON payload into a semantic impact kind.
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
    (parsed !== null &&
      APPROVAL_COMMAND_JSON_KEYS.some((key) => typeof parsed[key] === "string"))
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
        ...APPROVAL_COMMAND_JSON_KEYS,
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

// Matches Rust `is_command_approval` in `core/runtime/src/runtime/command_rules/mod.rs`.
function isCommandApprovalTitle(title: string): boolean {
  const lower = title.trim().toLowerCase();
  return (
    lower === "bash" ||
    lower === "shell" ||
    lower === "execute" ||
    lower === "command" ||
    lower === "command execution" ||
    lower === "run command" ||
    lower.includes("执行命令") ||
    lower.includes("运行命令")
  );
}

// Extracts a single-line command pattern matching Rust `extract_approval_command`.
export function extractCommandRulePattern(
  title: string,
  detail: string,
  explicitCommand?: string | null,
): string | null {
  const explicit = explicitCommand?.trim();
  if (explicit) {
    return /[\r\n]/.test(explicit) ? null : explicit;
  }
  const rawDetail = detail.trim();
  const parsed = tryParseJsonRecord(rawDetail);
  let candidate: string | null = null;
  if (parsed) {
    candidate = pickStringField(parsed, APPROVAL_COMMAND_JSON_KEYS);
  } else if (isCommandApprovalTitle(title) && rawDetail.length > 0) {
    // Reject multi-line plain-text details instead of slicing prose.
    if (/[\r\n]/.test(rawDetail)) return null;
    candidate = rawDetail;
  }
  if (!candidate || /[\r\n]/.test(candidate)) return null;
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

const FORBIDDEN_PERSISTENT_SCOPE_WORDS = new Set([
  "session",
  "always",
  "forever",
  "permanent",
  "workspace",
  "project",
  "thread",
  "global",
  "all",
  "remember",
  "persist",
  "persistent",
  "trust",
  "auto",
  "prefix",
  "save",
]);

const FORBIDDEN_ALLOW_ONLY_DENY_WORDS = new Set([
  "deny",
  "reject",
  "decline",
  "cancel",
]);

const FORBIDDEN_PERSISTENT_SCOPE_CJK = [
  "始终",
  "永久",
  "记住",
  "信任",
  "工作区",
  "项目",
  "全局",
  "本会话",
  "此项目",
  "全部",
] as const;

// Returns whether an untyped option's identifier or label names a persistent approval scope.
function hasPersistentScopeTerm(
  words: readonly string[],
  raw: string,
): boolean {
  return (
    words.some((w) => FORBIDDEN_PERSISTENT_SCOPE_WORDS.has(w)) ||
    FORBIDDEN_PERSISTENT_SCOPE_CJK.some((term) => raw.includes(term))
  );
}

// Splits an identifier and label into lowercase ASCII word tokens honoring camelCase/acronyms, matching Rust `word_tokens`.
function optionWordTokens(id: string, label: string): string[] {
  const combined = `${id} ${label}`;
  const tokens: string[] = [];
  let current = "";
  for (let i = 0; i < combined.length; i += 1) {
    const ch = combined[i] ?? "";
    if (!/[A-Za-z0-9]/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    const prev = i > 0 ? (combined[i - 1] ?? "") : "";
    const next = i + 1 < combined.length ? (combined[i + 1] ?? "") : "";
    const isUpper = ch >= "A" && ch <= "Z";
    const splitBefore =
      current.length > 0 &&
      isUpper &&
      ((prev >= "a" && prev <= "z") ||
        (prev >= "0" && prev <= "9") ||
        (prev >= "A" && prev <= "Z" && next >= "a" && next <= "z"));
    if (splitBefore) {
      tokens.push(current);
      current = "";
    }
    current += ch.toLowerCase();
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

// Selects the provider's safe allow-once option ID (never session/always/workspace) for one-click rule approval.
export function selectAllowOnceOptionId(
  options: readonly InteractionOption[],
): string | null {
  const typed = options.find((option) => option.kind === "allowOnce");
  if (typed) return typed.id;
  if (options.some((option) => option.kind != null)) return null;
  for (const candidate of EXACT_ALLOW_ONCE_OPTION_IDS) {
    const match = options.find(
      (option) => option.id.trim().toLowerCase() === candidate,
    );
    if (match) return match.id;
  }
  const fallback = options.find((option) => {
    const words = optionWordTokens(option.id, option.label);
    const raw = `${option.id} ${option.label}`.toLowerCase();
    const isPositive =
      words.some(
        (w) =>
          w === "allow" || w === "accept" || w === "approve" || w === "once",
      ) ||
      raw.includes("允许") ||
      raw.includes("同意");
    const isForbidden =
      hasPersistentScopeTerm(words, raw) ||
      words.some((w) => FORBIDDEN_ALLOW_ONLY_DENY_WORDS.has(w)) ||
      raw.includes("拒绝");
    return isPositive && !isForbidden;
  });
  return fallback?.id ?? null;
}

// Selects the provider's deny-once option ID for one-click rule denial, or null for Dismiss fallback.
export function selectDenyOptionId(
  options: readonly InteractionOption[],
): string | null {
  const typed = options.find((option) => option.kind === "denyOnce");
  if (typed) return typed.id;
  if (options.some((option) => option.kind != null)) return null;
  for (const candidate of EXACT_DENY_OPTION_IDS) {
    const match = options.find(
      (option) => option.id.trim().toLowerCase() === candidate,
    );
    if (match) return match.id;
  }
  const fallback = options.find((option) => {
    const words = optionWordTokens(option.id, option.label);
    const raw = `${option.id} ${option.label}`.toLowerCase();
    const isNegative =
      words.some(
        (w) =>
          w === "deny" || w === "reject" || w === "decline" || w === "cancel",
      ) ||
      raw.includes("拒绝") ||
      raw.includes("取消");
    const isPositive = words.some(
      (w) => w === "allow" || w === "accept" || w === "approve",
    );
    return isNegative && !isPositive && !hasPersistentScopeTerm(words, raw);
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
  private readonly entries: LRUCache<string, "pending" | "settled">;

  // Initializes the bounded submission guard with an explicit upper entry limit.
  constructor(maxEntries: number = MAX_CACHED_INTERACTION_DRAFTS) {
    this.entries = new LRUCache({ max: Math.max(1, maxEntries) });
  }

  // Acquires the in-flight lock for requestId; returns false if pending or already settled.
  begin(requestId: string): boolean {
    if (this.entries.has(requestId)) return false;
    this.entries.set(requestId, "pending");
    return true;
  }

  // Marks requestId as settled so duplicate clicks are ignored until the snapshot removes it.
  markSettled(requestId: string): void {
    this.entries.set(requestId, "settled");
  }

  // Releases the in-flight lock after a retryable failure so the user can retry.
  finish(requestId: string): void {
    this.entries.delete(requestId);
  }

  // Removes locks for requests that are no longer present in the live snapshot.
  pruneClosed(openRequestIds: ReadonlySet<string>): void {
    for (const key of [...this.entries.keys()]) {
      if (!openRequestIds.has(key)) {
        this.entries.delete(key);
      }
    }
  }

  // Checks whether a reply for requestId is currently pending or settled.
  isPending(requestId: string): boolean {
    return this.entries.has(requestId);
  }

  // Returns the current number of tracked locks (for boundary tests).
  size(): number {
    return this.entries.size;
  }
}
