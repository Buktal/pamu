/**
 * Pure shell-syntax and wrapper safety checks mirroring Rust command-rule validation
 * (`core/runtime/src/runtime/command_rules/parser.rs`).
 */

const UNSAFE_ALLOW_BUILTINS = new Set(["eval", "source", "."]);
const FORCE_UNSAFE_ALLOW_WRAPPERS = new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "env",
  "command",
  "exec",
  "nohup",
  "sudo",
  "nice",
  "timeout",
  "xargs",
  "busybox",
]);
const POSIX_SHELL_WRAPPERS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ash",
  "ksh",
  "mksh",
  "fish",
  "csh",
  "tcsh",
]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Extracts lowercased executable basename across POSIX `/` and Windows `\` separators, stripping trailing `.exe`.
function commandTokenBasename(token: string): string {
  const trimmed = token.replace(/[/\\]+$/, "");
  const parts = trimmed.split(/[/\\]/);
  const base = (parts.at(-1) ?? "").toLowerCase();
  return base.endsWith(".exe") ? base.slice(0, -4) : base;
}

// Returns whether a Windows drive (`C:\`), UNC (`\\`), or relative (`.\`, `..\`) path starts at `idx`.
function startsWindowsPath(input: string, idx: number): boolean {
  const ch = input[idx] ?? "";
  const next = input[idx + 1] ?? "";
  const third = input[idx + 2] ?? "";
  const isDrive = /^[A-Za-z]$/.test(ch) && next === ":" && third === "\\";
  const isUnc = ch === "\\" && next === "\\";
  const isDotRel = ch === "." && next === "\\";
  const isDotDotRel = ch === "." && next === "." && third === "\\";
  return isDrive || isUnc || isDotRel || isDotDotRel;
}

// Returns whether a Windows path begins at `idx` (at token start or right after `=` / `:`).
function entersWindowsPath(
  input: string,
  idx: number,
  currentToken: string,
): boolean {
  return (
    (currentToken.length === 0 ||
      currentToken.endsWith("=") ||
      currentToken.endsWith(":")) &&
    startsWindowsPath(input, idx)
  );
}

type DoubleQuoteStep =
  | { kind: "close"; trailingBackslash: boolean; consumed: number }
  | { kind: "unsafe"; ch: string | null; consumed: number }
  | { kind: "char"; ch: string | null; consumed: number };

// Mirrors `core/runtime/src/runtime/command_rules/matcher.rs::step_double_quoted_char`.
function stepDoubleQuotedChar(
  command: string,
  idx: number,
  inWindowsPath: boolean,
): DoubleQuoteStep {
  const ch = command[idx] ?? "";
  if (ch === '"') {
    return { kind: "close", trailingBackslash: false, consumed: 1 };
  }
  if (ch === "\\" && inWindowsPath) {
    const next = command[idx + 1];
    const afterNext = command[idx + 2];
    if (next === '"') {
      const endsToken =
        afterNext === undefined ||
        /\s/.test(afterNext) ||
        ";|&)><".includes(afterNext);
      if (endsToken) {
        return { kind: "close", trailingBackslash: true, consumed: 2 };
      }
      return { kind: "char", ch: '"', consumed: 2 };
    }
    return { kind: "char", ch: "\\", consumed: 1 };
  }
  if (ch === "\\") {
    const next = command[idx + 1];
    if (next === "$" || next === "`" || next === '"' || next === "\\") {
      return { kind: "char", ch: next, consumed: 2 };
    }
    if (next === "\n" || next === "\r" || next === undefined) {
      return { kind: "unsafe", ch: null, consumed: 1 };
    }
    return { kind: "char", ch: "\\", consumed: 1 };
  }
  if (ch === "`" || ch === "$") {
    return { kind: "unsafe", ch, consumed: 1 };
  }
  return { kind: "char", ch, consumed: 1 };
}

// Splits a balanced simple command line into unquoted word tokens while preserving Windows backslashes.
function splitSimpleCommandTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let inWindowsPath = false;
  let hasToken = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else current += ch;
      continue;
    }
    if (inDouble) {
      if (!inWindowsPath && entersWindowsPath(command, i, current)) {
        inWindowsPath = true;
      }
      const step = stepDoubleQuotedChar(command, i, inWindowsPath);
      if (step.kind === "close") {
        if (step.trailingBackslash) current += "\\";
        inDouble = false;
        inWindowsPath = false;
      } else if (step.ch !== null) {
        current += step.ch;
      }
      i += step.consumed - 1;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      inWindowsPath = false;
      continue;
    }
    if (!inWindowsPath && entersWindowsPath(command, i, current)) {
      inWindowsPath = true;
    }
    hasToken = true;
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "\\" && inWindowsPath) {
      current += "\\";
    } else if (ch === "\\" && i + 1 < command.length) {
      current += command[i + 1] ?? "";
      i += 1;
    } else {
      current += ch;
    }
  }
  if (hasToken) tokens.push(current);
  return tokens;
}

// Returns true when a POSIX shell invocation passes `-c`, combined short flags containing `c`, or `--command`.
function hasShellCommandExecutionFlag(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] ?? "";
    if (token === "--") return false;
    if (token === "--command" || token.startsWith("--command=")) return true;
    if (
      token === "-o" ||
      token === "+o" ||
      token === "-O" ||
      token === "+O" ||
      token === "--rcfile" ||
      token === "--init-file"
    ) {
      i += 1;
      continue;
    }
    if (token.startsWith("--")) continue;
    if (token.startsWith("+") && token.length > 1) {
      if (
        (token.endsWith("o") || token.endsWith("O")) &&
        i + 1 < args.length &&
        !(args[i + 1] ?? "").startsWith("-") &&
        !(args[i + 1] ?? "").startsWith("+")
      ) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith("-") && token.length > 1) {
      const short = token.slice(1);
      let extraArgSlots = 0;
      let foundC = false;
      for (let j = 0; j < short.length; j += 1) {
        const ch = short[j];
        if (ch === "o" || ch === "O") {
          const rest = short.slice(j + 1);
          if (rest.length === 0) {
            extraArgSlots += 1;
            continue;
          }
          // Never scan attached option-name characters (e.g. `c` in `-onoclobber`) as flags.
          break;
        }
        if (ch === "c") {
          foundC = true;
        }
      }
      if (foundC) return true;
      i += extraArgSlots;
      continue;
    }
    return false;
  }
  return false;
}

// Scans raw shell characters outside wrapper inspection, returning true on unsafe syntax or unclosed quotes.
function hasUnsafeShellChars(command: string): boolean {
  if (/[\r\n]/.test(command)) return true;
  let inSingle = false;
  let inDouble = false;
  let inWindowsPath = false;
  let escaped = false;
  let atTokenStart = true;
  let currentToken = "";
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i] ?? "";
    const next = command[i + 1] ?? "";
    if (escaped) {
      escaped = false;
      currentToken += ch;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else currentToken += ch;
      continue;
    }
    if (inDouble) {
      if (!inWindowsPath && entersWindowsPath(command, i, currentToken)) {
        inWindowsPath = true;
      }
      const step = stepDoubleQuotedChar(command, i, inWindowsPath);
      if (step.kind === "unsafe") {
        return true;
      }
      if (step.kind === "close") {
        if (step.trailingBackslash) currentToken += "\\";
        inDouble = false;
        inWindowsPath = false;
      } else if (step.ch !== null) {
        currentToken += step.ch;
      }
      i += step.consumed - 1;
      continue;
    }
    if (!inWindowsPath && entersWindowsPath(command, i, currentToken)) {
      inWindowsPath = true;
    }
    if (ch === "\\") {
      if (inWindowsPath) currentToken += ch;
      else escaped = true;
      atTokenStart = false;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      atTokenStart = false;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      atTokenStart = false;
      continue;
    }
    if (ch === "#" && atTokenStart) return true;
    if (ch === "$" && next === "'") return true;
    if (";|><&`$(){}^".includes(ch)) return true;
    if (/\s/.test(ch)) {
      atTokenStart = true;
      inWindowsPath = false;
      currentToken = "";
    } else {
      atTokenStart = false;
      currentToken += ch;
    }
  }
  return inSingle || inDouble || escaped;
}

// Mirrors Rust command-rule safety checks (`core/runtime/src/runtime/command_rules/parser.rs`).
export function hasUnsafeShellSyntaxForAllowRule(command: string): boolean {
  if (hasUnsafeShellChars(command)) return true;
  const tokens = splitSimpleCommandTokens(command.trim());
  let cmdIdx = 0;
  while (
    cmdIdx < tokens.length &&
    ENV_ASSIGNMENT_RE.test(tokens[cmdIdx] ?? "")
  ) {
    cmdIdx += 1;
  }
  const executable = tokens[cmdIdx] ?? "";
  const base = commandTokenBasename(executable);
  if (
    UNSAFE_ALLOW_BUILTINS.has(executable) ||
    FORCE_UNSAFE_ALLOW_WRAPPERS.has(base)
  ) {
    return true;
  }
  return (
    POSIX_SHELL_WRAPPERS.has(base) &&
    hasShellCommandExecutionFlag(tokens.slice(cmdIdx + 1))
  );
}
