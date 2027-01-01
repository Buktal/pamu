/**
 * Cross-platform shell command normalizer and tokenizer for MCP smart paste.
 * Handles markdown code fences, POSIX (`\`) and cmd (`^`) line continuations,
 * leading `$ ` shell prompts, quoted arguments, and leading `KEY=VALUE` env assignments.
 */

const ENV_ASSIGNMENT_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CODE_FENCE_RE = /^```[A-Za-z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/;

/** One parsed shell token preserving whether quoting covered the full token or key prefix. */
export interface ShellToken {
  value: string;
  quoted: boolean;
  keyQuoted: boolean;
}

export type TokenizeShellResult =
  { ok: true; tokens: ShellToken[] } | { ok: false };

// Strips an optional outer markdown code fence from a pasted snippet.
export function stripMarkdownCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = CODE_FENCE_RE.exec(trimmed);
  return match?.[1] ? match[1].trim() : trimmed;
}

// Collapses POSIX `\` and Windows `^` line continuations outside single quotes and trims leading `$ `.
export function normalizeShellCommandLines(raw: string): string[] {
  const unfenced = stripMarkdownCodeFence(raw);
  let collapsed = "";
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < unfenced.length; i += 1) {
    const ch = unfenced[i] ?? "";
    const next = unfenced[i + 1] ?? "";
    const next2 = unfenced[i + 2] ?? "";

    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      collapsed += ch;
      continue;
    }
    if (!inSingle && ch === '"' && unfenced[i - 1] !== "\\") {
      inDouble = !inDouble;
      collapsed += ch;
      continue;
    }
    if (!inSingle && (ch === "\\" || (!inDouble && ch === "^"))) {
      if (next === "\n") {
        i += 1;
        continue;
      }
      if (next === "\r" && next2 === "\n") {
        i += 2;
        continue;
      }
    }
    collapsed += ch;
  }

  return collapsed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => line.replace(/^\$\s+/, "").trim())
    .filter((line) => line.length > 0);
}

// Returns true when an unquoted backslash should escape the following character rather than stay literal.
function isEscapableUnquotedChar(next: string): boolean {
  return /[\s"'\\;|&=$]/.test(next);
}

// Tokenizes a single normalized shell command line with POSIX single/double quotes and pragmatic Windows path handling.
export function tokenizeShellCommand(line: string): TokenizeShellResult {
  const tokens: ShellToken[] = [];
  let current = "";
  let hasToken = false;
  let quoted = false;
  let keyQuoted = false;
  let seenEquals = false;
  let quoteMode: "'" | '"' | null = null;

  const flush = () => {
    if (!hasToken) return;
    tokens.push({ value: current, quoted, keyQuoted });
    current = "";
    hasToken = false;
    quoted = false;
    keyQuoted = false;
    seenEquals = false;
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] ?? "";
    if (quoteMode === "'") {
      if (ch === "'") {
        quoteMode = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quoteMode === '"') {
      if (ch === '"') {
        quoteMode = null;
        continue;
      }
      if (ch === "\\") {
        const next = line[i + 1];
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    hasToken = true;
    if (ch === "'" || ch === '"') {
      quoteMode = ch;
      quoted = true;
      if (!seenEquals) keyQuoted = true;
      continue;
    }
    if (ch === "\\") {
      const next = line[i + 1];
      if (next !== undefined && isEscapableUnquotedChar(next)) {
        current += next;
        i += 1;
        continue;
      }
      current += ch;
      continue;
    }
    if (ch === "=") {
      seenEquals = true;
    }
    current += ch;
  }

  if (quoteMode !== null) {
    return { ok: false };
  }
  flush();
  return { ok: true, tokens };
}

// Extracts leading unquoted `KEY=VALUE` environment assignments (optionally preceded by `env`) from shell tokens.
export function extractLeadingEnvAssignments(tokens: readonly ShellToken[]): {
  envEntries: Array<[string, string]>;
  rest: ShellToken[];
} {
  const envEntries: Array<[string, string]> = [];
  let idx = 0;
  if (tokens[0] && !tokens[0].quoted && tokens[0].value === "env") {
    idx = 1;
  }
  while (idx < tokens.length) {
    const token = tokens[idx];
    if (!token || token.keyQuoted) break;
    const eqIdx = token.value.indexOf("=");
    if (eqIdx <= 0) break;
    const key = token.value.slice(0, eqIdx);
    if (!ENV_ASSIGNMENT_KEY_RE.test(key)) break;
    envEntries.push([key, token.value.slice(eqIdx + 1)]);
    idx += 1;
  }
  return { envEntries, rest: tokens.slice(idx) };
}
