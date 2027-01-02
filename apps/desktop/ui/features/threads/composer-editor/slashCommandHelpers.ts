/**
 * Pure slash-command trigger extraction, Chinese `、` normalization, candidate merging,
 * fuzzy match ranking, and history/programmatic update suppression helpers.
 * Guarantees local UI commands (`/model`, `/mode`) never shadow provider-native commands.
 * Leading `/command` token classification mirrors
 * `core/runtime/src/runtime/session_ops/handoff_delivery.rs::is_pure_leading_slash_command`.
 */
import type { SlashCommandInfo, SlashCommandSource } from "@pamu/contracts";
import {
  type ActiveComposerTokenSnapshot,
  type ActiveComposerTrigger,
  type ComposerTextSelectionSnapshot,
  extractMidPromptSlashSkillTrigger,
} from "./tokenTriggers";

export type SlashTriggerMode = "prompt_start" | "mid_prompt";

export type LocalSlashCommandAction = "model" | "mode";

export interface SlashCommandCandidate {
  id: string;
  name: string;
  description: string;
  argumentHint: string | null;
  source: SlashCommandSource | "local";
  localAction?: LocalSlashCommandAction;
}

export interface LocalSlashDescriptions {
  model: string;
  mode: string;
  compact?: string;
  compactArgumentHint?: string;
}

export interface CompactSlashCapabilityOptions {
  /** Whether the current composer target (active thread) exposes `/compact`. */
  allowCompact?: boolean;
  /** Whether the active provider dynamically supports context compaction. */
  compactSupported?: boolean;
  /** Whether the active provider accepts custom instructions after `/compact`. */
  compactCustomInstructions?: boolean;
}

export interface ParsedCompactSlashCommand {
  customInstructions: string | null;
}

const PROMPT_START_SLASH_RE = /^(?:\/([^\s/]*)|、([A-Za-z0-9_:-]*))$/;
const LEADING_SLASH_COMMAND_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_:-]*$/;
const COMPACT_SUBMIT_RE = /^\s*\/compact(?:\s+([\s\S]*))?$/i;

// Returns true when `prompt` begins with a valid `/command` token (excluding `//` comments and filesystem paths like `/src/...`).
export function isLeadingSlashCommandPrompt(prompt: string): boolean {
  const trimmed = prompt.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) {
    return false;
  }
  const firstToken = trimmed.slice(1).split(/\s+/, 1)[0] ?? "";
  return LEADING_SLASH_COMMAND_TOKEN_RE.test(firstToken);
}

// Parses a prompt-start `/compact [custom instructions]` submission, returning null for ordinary prompts.
export function parseCompactSlashCommand(
  prompt: string,
): ParsedCompactSlashCommand | null {
  const match = COMPACT_SUBMIT_RE.exec(prompt);
  if (!match) {
    return null;
  }
  const trimmedInstructions = match[1]?.trim() ?? "";
  return {
    customInstructions:
      trimmedInstructions.length > 0 ? trimmedInstructions : null,
  };
}

const SUPPRESSED_UPDATE_TAGS = new Set<string>([
  "pamu-composer-programmatic",
  "pamu-composer-history",
  "historic",
  "history-merge",
]);

const LEADING_CHINESE_SLASH_ONLY_RE = /^、[A-Za-z0-9_:-]*$/;

// Returns true only when outside IME composition and a prompt-start `、` looks like a slash-command trigger.
export function shouldNormalizeLeadingChineseSlash(params: {
  text: string;
  cursorOffset: number;
  isAtPromptStart: boolean;
  isComposing: boolean;
}): boolean {
  if (params.isComposing || !params.isAtPromptStart) {
    return false;
  }
  if (params.cursorOffset < 1 || !params.text.startsWith("、")) {
    return false;
  }
  return LEADING_CHINESE_SLASH_ONLY_RE.test(params.text);
}

// Normalizes a leading Chinese dunhao (`、`) at prompt start into an ASCII `/`.
export function normalizeLeadingChineseSlash(text: string): string {
  if (text.startsWith("、")) {
    return `/${text.slice(1)}`;
  }
  return text;
}

// Extracts an active `/` (or leading `、`) trigger strictly at prompt start (never mid-sentence or in file paths).
export function extractPromptStartSlashTrigger(
  textBeforeCursor: string,
  isAtPromptStart: boolean,
): ActiveComposerTrigger | null {
  if (!isAtPromptStart) {
    return null;
  }
  const match = PROMPT_START_SLASH_RE.exec(textBeforeCursor);
  if (!match) {
    return null;
  }
  return {
    trigger: "/",
    query: match[1] ?? match[2] ?? "",
  };
}

// Builds a prompt-start slash token snapshot when the caret is inside a leading `/query` token.
export function createPromptStartSlashSnapshot(
  selection: ComposerTextSelectionSnapshot,
  isAtPromptStart: boolean,
): ActiveComposerTokenSnapshot | null {
  const trigger = extractPromptStartSlashTrigger(
    selection.textBeforeCursor,
    isAtPromptStart,
  );
  if (!trigger) {
    return null;
  }
  const tokenStart = 0;
  const tokenEnd = selection.cursorOffset;
  return {
    ...trigger,
    nodeKey: selection.nodeKey,
    tokenStart,
    tokenEnd,
    tokenText: selection.text.slice(tokenStart, tokenEnd),
  };
}

// Builds a dual-mode `/` token snapshot: commands + skills at prompt start, skills only mid-prompt or on lines 2+.
export function createSlashTriggerSnapshot(
  selection: ComposerTextSelectionSnapshot,
  isAtPromptStart: boolean,
  isAtNonFirstLineStart = false,
): { snapshot: ActiveComposerTokenSnapshot; mode: SlashTriggerMode } | null {
  const promptStart = createPromptStartSlashSnapshot(
    selection,
    isAtPromptStart,
  );
  if (promptStart) {
    return { snapshot: promptStart, mode: "prompt_start" };
  }
  const midPrompt = extractMidPromptSlashSkillTrigger(
    selection.textBeforeCursor,
    isAtNonFirstLineStart,
  );
  if (!midPrompt) {
    return null;
  }
  const tokenStart = selection.cursorOffset - midPrompt.query.length - 1;
  const tokenEnd = selection.cursorOffset;
  return {
    mode: "mid_prompt",
    snapshot: {
      ...midPrompt,
      nodeKey: selection.nodeKey,
      tokenStart,
      tokenEnd,
      tokenText: selection.text.slice(tokenStart, tokenEnd),
    },
  };
}

// Returns true when Lexical update tags indicate programmatic hydration or undo/redo history navigation.
export function isSlashPopupSuppressedByUpdateTags(
  tags: ReadonlySet<string>,
): boolean {
  for (const tag of tags) {
    if (SUPPRESSED_UPDATE_TAGS.has(tag)) {
      return true;
    }
  }
  return false;
}

// Merges provider-native commands with built-in zero-side-effect local commands without ever shadowing native names.
export function mergeSlashCommandCandidates(
  nativeCommands: readonly SlashCommandInfo[],
  localDescriptions: LocalSlashDescriptions,
  compactOptions?: CompactSlashCapabilityOptions,
): SlashCommandCandidate[] {
  const candidates: SlashCommandCandidate[] = [];
  const seenNative = new Set<string>();
  const shouldGateCompact = compactOptions !== undefined;
  const compactEnabled = Boolean(
    compactOptions?.allowCompact && compactOptions?.compactSupported,
  );
  const customInstructionsEnabled = Boolean(
    compactOptions?.compactCustomInstructions,
  );

  for (const command of nativeCommands) {
    const cleanedName = command.name.trim().replace(/^\/+/, "");
    if (!cleanedName) continue;
    const dedupeKey = cleanedName.toLowerCase();
    // Hide `/compact` whenever capability gating is active and the current instance/view does not support it.
    if (shouldGateCompact && dedupeKey === "compact" && !compactEnabled) {
      continue;
    }
    if (seenNative.has(dedupeKey)) continue;
    seenNative.add(dedupeKey);
    const argumentHint =
      shouldGateCompact && dedupeKey === "compact"
        ? customInstructionsEnabled
          ? command.argumentHint?.trim() ||
            localDescriptions.compactArgumentHint ||
            null
          : null
        : command.argumentHint?.trim() || null;
    candidates.push({
      id: `native:${cleanedName}`,
      name: cleanedName,
      description:
        (command.description ?? "").trim() ||
        (dedupeKey === "compact" ? (localDescriptions.compact ?? "") : ""),
      argumentHint,
      source: command.source,
    });
  }

  // Synthesize `/compact` for capability-enabled providers that do not publish it in their static slash list (e.g. Codex/OpenCode/Pi).
  if (compactEnabled && !seenNative.has("compact")) {
    seenNative.add("compact");
    candidates.push({
      id: "native:compact",
      name: "compact",
      description: localDescriptions.compact ?? "",
      argumentHint: customInstructionsEnabled
        ? (localDescriptions.compactArgumentHint ?? null)
        : null,
      source: "native",
    });
  }

  // Always expose local `/model` and `/mode` under distinct `local:` ids so they never shadow native commands.
  candidates.push(
    {
      id: "local:model",
      name: "model",
      description: localDescriptions.model,
      argumentHint: null,
      source: "local",
      localAction: "model",
    },
    {
      id: "local:mode",
      name: "mode",
      description: localDescriptions.mode,
      argumentHint: null,
      source: "local",
      localAction: "mode",
    },
  );

  return candidates;
}

// Computes an ordered fuzzy subsequence score for `needle` inside `haystack`, or -1 when not a subsequence.
function fuzzySubsequenceScore(haystack: string, needle: string): number {
  let haystackIndex = 0;
  let score = 400;
  let consecutive = 0;
  let firstMatch = -1;
  let lastMatch = -1;

  for (let i = 0; i < needle.length; i += 1) {
    const ch = needle[i];
    if (!ch) continue;
    const found = haystack.indexOf(ch, haystackIndex);
    if (found === -1) {
      return -1;
    }
    if (firstMatch === -1) {
      firstMatch = found;
    }
    if (found === haystackIndex) {
      consecutive += 1;
      score += 18 * consecutive;
    } else {
      consecutive = 0;
      const prevChar = haystack[found - 1];
      if (prevChar === "-" || prevChar === "_" || prevChar === ":") {
        score += 14;
      }
    }
    lastMatch = found;
    haystackIndex = found + 1;
  }

  const spanPenalty =
    firstMatch >= 0 && lastMatch >= firstMatch
      ? lastMatch - firstMatch - needle.length + 1
      : 0;
  return score - Math.max(0, spanPenalty) * 3 - Math.max(0, firstMatch) * 2;
}

// Scores one slash command candidate against a normalized query string (-1 means excluded).
export function scoreSlashCommandCandidate(
  candidate: SlashCommandCandidate,
  rawQuery: string,
): number {
  const query = rawQuery.trim().toLowerCase();
  const name = candidate.name.toLowerCase();
  const description = candidate.description.toLowerCase();
  const nativeBonus = candidate.source === "local" ? 0 : 12;

  if (!query) {
    return 100 + nativeBonus;
  }
  if (name === query) {
    return 1_000 + nativeBonus;
  }
  if (name.startsWith(query)) {
    return 820 + nativeBonus - Math.min(80, name.length - query.length);
  }
  const substringIndex = name.indexOf(query);
  if (substringIndex !== -1) {
    return 640 + nativeBonus - substringIndex * 4;
  }
  const fuzzy = fuzzySubsequenceScore(name, query);
  if (fuzzy >= 0) {
    return fuzzy + nativeBonus;
  }
  if (description.includes(query)) {
    return 220 + nativeBonus;
  }
  return -1;
}

// Filters and ranks slash command candidates so the strongest match is always pre-highlighted at index 0.
export function rankSlashCommandCandidates(
  candidates: readonly SlashCommandCandidate[],
  query: string,
): SlashCommandCandidate[] {
  const scored: Array<{
    candidate: SlashCommandCandidate;
    score: number;
    order: number;
  }> = [];

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    if (!candidate) continue;
    const score = scoreSlashCommandCandidate(candidate, query);
    if (score >= 0) {
      scored.push({ candidate, score, order: index });
    }
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) {
      return right.score - left.score;
    }
    const leftLocal = left.candidate.source === "local" ? 1 : 0;
    const rightLocal = right.candidate.source === "local" ? 1 : 0;
    if (leftLocal !== rightLocal) {
      return leftLocal - rightLocal;
    }
    return left.order - right.order;
  });

  return scored.map((entry) => entry.candidate);
}

// Strips a redundant leading `(plugin)` prefix from a namespaced command's description.
export function formatSlashCommandDescription(
  name: string,
  description: string,
  argumentHint: string | null,
): string | undefined {
  const trimmed = description.trim();
  if (!trimmed) {
    const fallback = argumentHint?.trim();
    return fallback && fallback.length > 0 ? fallback : undefined;
  }
  const colonIdx = name.indexOf(":");
  if (colonIdx > 0) {
    const ns = name.slice(0, colonIdx);
    const prefix = `(${ns})`;
    if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
      const stripped = trimmed.slice(prefix.length).trim();
      if (stripped.length > 0) return stripped;
    }
  }
  return trimmed;
}
