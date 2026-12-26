/**
 * Preprocesses Markdown before KaTeX math parsing so single-dollar inline math works reliably
 * while ordinary currency ranges ($5-$10) and shell environment variables ($HOME ... $PATH) stay plain text.
 */

const MARKDOWN_FENCE_PATTERN = /^(?: {0,3})(`{3,}|~{3,})(.*)$/;
const LIKELY_MATH_SYNTAX_PATTERN =
  /[\\{}^_=+\-*/<>|()[\]∇∂∫∑√∞≈≠≤≥±×÷πΠα-ωΑ-Ω]/u;
const TEX_COMMAND_PATTERN = /\\[A-Za-z]+/;
const SIMPLE_MATH_IDENTIFIER_PATTERN =
  /^(?:[A-Za-z]|[a-z][A-Za-z0-9]{1,2}|\d+(?:\.\d+)?)$/;
const COMPACT_CURRENCY_RANGE_PREFIX_PATTERN =
  /^(?:\d[\d,]*(?:\.\d+)?|\.\d+)[+\-*/]$/;
const COMPACT_CURRENCY_AMOUNT_START_PATTERN = /^(?:\d|\.\d)/;
const SHELL_ENV_VAR_PATH_PREFIX_PATTERN =
  /^[A-Z_][A-Z0-9_]+(?:[/:\\.-][^\s$]*)?$/;
const SHELL_ENV_VAR_START_PATTERN = /^[A-Z_][A-Z0-9_]+/;

// Parses an opening CommonMark fenced code block line (rejecting backticks inside backtick info strings).
function parseOpeningFence(
  line: string,
): { marker: "`" | "~"; length: number } | null {
  const match = MARKDOWN_FENCE_PATTERN.exec(line);
  if (!match) return null;
  const sequence = match[1] ?? "";
  const marker = sequence[0] as "`" | "~";
  const infoString = match[2] ?? "";
  if (marker === "`" && infoString.includes("`")) {
    return null;
  }
  return { marker, length: sequence.length };
}

// Reports whether line validly closes activeFence (matching fence marker, >= length, whitespace-only tail).
function isClosingFence(
  line: string,
  activeFence: { marker: "`" | "~"; length: number },
): boolean {
  const match = MARKDOWN_FENCE_PATTERN.exec(line);
  if (!match) return false;
  const sequence = match[1] ?? "";
  if (
    sequence[0] !== activeFence.marker ||
    sequence.length < activeFence.length
  ) {
    return false;
  }
  return /^[ \t\r]*$/.test(match[2] ?? "");
}

// Reports whether the character at index is preceded by an odd number of backslashes.
function isEscapedCharacter(text: string, index: number): boolean {
  let slashCount = 0;
  for (
    let cursor = index - 1;
    cursor >= 0 && text[cursor] === "\\";
    cursor -= 1
  ) {
    slashCount += 1;
  }
  return slashCount % 2 === 1;
}

// Reports whether index points to an unescaped single '$' delimiter (not part of '$$').
function isSingleDollarDelimiter(text: string, index: number): boolean {
  return (
    text[index] === "$" &&
    text[index - 1] !== "$" &&
    text[index + 1] !== "$" &&
    !isEscapedCharacter(text, index)
  );
}

// Locates the next unescaped single '$' delimiter starting at startIndex, or -1 if absent.
function findClosingSingleDollar(text: string, startIndex: number): number {
  for (let index = startIndex; index < text.length; index += 1) {
    if (isSingleDollarDelimiter(text, index)) return index;
  }
  return -1;
}

// Heuristic check for whether a single-dollar span contains genuine math syntax rather than prose.
function isLikelySingleDollarMath(content: string): boolean {
  if (!content || content !== content.trim() || /[\r\n]/.test(content)) {
    return false;
  }
  if (
    TEX_COMMAND_PATTERN.test(content) ||
    LIKELY_MATH_SYNTAX_PATTERN.test(content)
  ) {
    return true;
  }
  return !/\s/.test(content) && SIMPLE_MATH_IDENTIFIER_PATTERN.test(content);
}

// Detects compact currency ranges like "$5-$10" whose second '$' would otherwise close a fake math span.
function isCompactCurrencyRange(
  text: string,
  closingIndex: number,
  content: string,
): boolean {
  if (!COMPACT_CURRENCY_RANGE_PREFIX_PATTERN.test(content)) {
    return false;
  }
  return COMPACT_CURRENCY_AMOUNT_START_PATTERN.test(
    text.slice(closingIndex + 1),
  );
}

// Detects shell env-var expressions joined by path or list separators such as "$HOME/$PATH" or "$HOME:$PATH".
function isShellEnvVarSequence(
  text: string,
  closingIndex: number,
  content: string,
): boolean {
  if (!SHELL_ENV_VAR_PATH_PREFIX_PATTERN.test(content)) {
    return false;
  }
  return SHELL_ENV_VAR_START_PATTERN.test(text.slice(closingIndex + 1));
}

// Escapes non-math single '$' occurrences in a plain-text segment outside code spans and records math presence.
function normalizeSingleDollarSegment(
  text: string,
  state: { hasMath: boolean },
): string {
  if (!text.includes("$")) return text;

  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    if (
      text[index] === "$" &&
      text[index + 1] === "$" &&
      !isEscapedCharacter(text, index)
    ) {
      state.hasMath = true;
      output += "$$";
      index += 1;
      continue;
    }

    if (!isSingleDollarDelimiter(text, index)) {
      output += text[index];
      continue;
    }

    const closingIndex = findClosingSingleDollar(text, index + 1);
    if (closingIndex === -1) {
      output += text[index];
      continue;
    }

    const content = text.slice(index + 1, closingIndex);
    if (
      isCompactCurrencyRange(text, closingIndex, content) ||
      isShellEnvVarSequence(text, closingIndex, content)
    ) {
      // Escape only the opening '$' so "$5-$10" and "$HOME/$PATH" stay literal text without triggering KaTeX.
      output += "\\$";
      continue;
    }

    if (isLikelySingleDollarMath(content)) {
      state.hasMath = true;
      output += text.slice(index, closingIndex + 1);
      index = closingIndex;
      continue;
    }

    // Escape non-math '$' so prose like "$5 and $10" or "$HOME and $PATH" stays literal text.
    output += "\\$";
  }

  return output;
}

// Finds the next contiguous backtick run matching targetLength exactly per CommonMark inline code rules.
function findExactBacktickRun(
  text: string,
  fromIndex: number,
  targetLength: number,
): number {
  let cursor = fromIndex;
  while (cursor < text.length) {
    const runStart = text.indexOf("`", cursor);
    if (runStart === -1) return -1;
    let runEnd = runStart + 1;
    while (text[runEnd] === "`") {
      runEnd += 1;
    }
    if (runEnd - runStart === targetLength) {
      return runStart;
    }
    cursor = runEnd;
  }
  return -1;
}

// Applies single-dollar normalization to one line while preserving inline backtick code spans.
function normalizeLineOutsideInlineCode(
  line: string,
  state: { hasMath: boolean },
): string {
  let output = "";
  let cursor = 0;

  while (cursor < line.length) {
    const codeStart = line.indexOf("`", cursor);
    if (codeStart === -1) {
      output += normalizeSingleDollarSegment(line.slice(cursor), state);
      break;
    }

    output += normalizeSingleDollarSegment(
      line.slice(cursor, codeStart),
      state,
    );

    let runEnd = codeStart + 1;
    while (line[runEnd] === "`") {
      runEnd += 1;
    }
    const runLength = runEnd - codeStart;
    const closeIndex = findExactBacktickRun(line, runEnd, runLength);
    if (closeIndex === -1) {
      output += line.slice(codeStart, runEnd);
      cursor = runEnd;
      continue;
    }

    output += line.slice(codeStart, closeIndex + runLength);
    cursor = closeIndex + runLength;
  }

  return output;
}

export interface NormalizedMarkdownMath {
  markdown: string;
  hasMath: boolean;
}

// Protects prose currency ranges and environment variables from single-dollar math while detecting math spans.
export function normalizeMarkdownMath(
  markdown: string,
): NormalizedMarkdownMath {
  if (!markdown.includes("$")) return { markdown, hasMath: false };

  const state = { hasMath: false };
  let output = "";
  let cursor = 0;
  let activeFence: { marker: "`" | "~"; length: number } | null = null;

  while (cursor < markdown.length) {
    const newlineIndex = markdown.indexOf("\n", cursor);
    const lineEnd = newlineIndex === -1 ? markdown.length : newlineIndex;
    const line = markdown.slice(cursor, lineEnd);
    const newline = newlineIndex === -1 ? "" : "\n";

    if (activeFence) {
      output += line + newline;
      if (isClosingFence(line, activeFence)) {
        activeFence = null;
      }
    } else {
      const openingFence = parseOpeningFence(line);
      if (openingFence) {
        output += line + newline;
        activeFence = openingFence;
      } else {
        output += normalizeLineOutsideInlineCode(line, state) + newline;
      }
    }

    cursor = lineEnd + newline.length;
  }

  return { markdown: output, hasMath: state.hasMath };
}

// Protects prose currency ranges and environment variables from single-dollar math while skipping code blocks.
export function normalizeSingleDollarMath(markdown: string): string {
  return normalizeMarkdownMath(markdown).markdown;
}

let katexStylesheetPromise: Promise<unknown> | null = null;

// Lazily loads the KaTeX stylesheet and Pamu layout overrides once on demand when math expressions render.
export function ensureKatexStylesheetLoaded(): Promise<unknown> {
  if (!katexStylesheetPromise) {
    katexStylesheetPromise = Promise.all([
      import("katex/dist/katex.min.css"),
      import("./katexOverrides.css"),
    ]).catch((error) => {
      katexStylesheetPromise = null;
      throw error;
    });
  }
  return katexStylesheetPromise;
}

export type MarkdownMathPlugin = ReturnType<
  typeof import("@streamdown/math").createMathPlugin
>;

let cachedMathPlugin: MarkdownMathPlugin | null = null;
let mathPluginPromise: Promise<MarkdownMathPlugin> | null = null;

// Returns the cached Streamdown KaTeX math plugin synchronously once loaded, or null before first math render.
export function getLoadedMarkdownMathPlugin(): MarkdownMathPlugin | null {
  return cachedMathPlugin;
}

// Lazily imports `@streamdown/math` and creates Pamu's guarded KaTeX plugin once on demand.
export function ensureMarkdownMathPluginLoaded(): Promise<MarkdownMathPlugin> {
  if (cachedMathPlugin) return Promise.resolve(cachedMathPlugin);
  if (!mathPluginPromise) {
    mathPluginPromise = import("@streamdown/math")
      .then(({ createMathPlugin }) => {
        // Enables display ($$...$$) and guarded inline ($...$) KaTeX rendering using semantic error color.
        const plugin = createMathPlugin({
          singleDollarTextMath: true,
          errorColor: "var(--muted-foreground)",
        });
        cachedMathPlugin = plugin;
        return plugin;
      })
      .catch((error) => {
        mathPluginPromise = null;
        throw error;
      });
  }
  return mathPluginPromise;
}
