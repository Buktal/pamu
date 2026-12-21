/**
 * Enforces DESIGN.md static rules across hand-written desktop UI code.
 * Uses TypeScript's AST parser to strip TS/JSX comments before scanning so comment examples
 * never trigger false positives, while catching duplicate CSS token declarations, raw colors,
 * raw palette/white/black classes, out-of-scale or retired `text-*` utilities, and raw `<button>` tags.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const VARIANT_PREFIX =
  "(?:(?:[a-z0-9-]+(?:\\/[a-z0-9-]+)?|\\[[^\\s\"'`]+\\]|(?:[a-z0-9-]+-)?\\[[^\\s\"'`]+\\]):)*";
const DISALLOWED_TEXT_SIZE = new RegExp(
  `(?:^|[\\s"'\`])${VARIANT_PREFIX}!?text-(?:[4-9]xl|\\[[^\\]]+\\]|ui-[a-z-]+)(?:\\/[^\\s"'\`]+)?!?(?=[\\s"'\`]|$)`,
  "g",
);
const RAW_PALETTE_CLASS = new RegExp(
  `(?:^|[\\s"'\`])${VARIANT_PREFIX}!?(?:bg|text|border(?:-[tblrxyse])?|ring(?:-offset)?|inset-ring|inset-shadow|outline|divide|fill|stroke|from|via|to|shadow|accent|caret|decoration|placeholder)-(?:(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\\d+|white|black)(?:\\/(?:\\d+(?:\\.\\d+)?|\\[[^\\]]+\\]))?!?(?=[\\s"'\`]|$)`,
  "g",
);
const DISALLOWED_PRESS_SHIFT = new RegExp(
  `(?:^|[\\s"'\`])${VARIANT_PREFIX}active:${VARIANT_PREFIX}!?-?translate-y-(?:px|0?\\.[0-9]+|[1-9][0-9.]*|\\[[^\\]]+\\])!?(?=[\\s"'\`]|$)`,
  "g",
);
const RAW_COLOR_LITERAL =
  /#[0-9a-fA-F]{3,8}\b|\b(?:oklch|rgb|rgba|hsl|hsla)\(/g;
const CSS_TOKEN_DECL = /(?:^|[{;])\s*(--[A-Za-z0-9_-]+)\s*:/gm;

const SCRIPT_RULES = [
  ["text-scale-only", DISALLOWED_TEXT_SIZE],
  ["semantic-token-only", RAW_PALETTE_CLASS],
  ["no-press-shift", DISALLOWED_PRESS_SHIFT],
  ["no-raw-color", RAW_COLOR_LITERAL],
];

// Recursively collects source files under `dir` while skipping CLI-generated UI primitives.
function walkFiles(dir, generatedUiDir) {
  const result = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (full === generatedUiDir) continue;
    if (entry.isDirectory()) {
      result.push(...walkFiles(full, generatedUiDir));
    } else if (entry.isFile()) {
      result.push(full);
    }
  }
  return result;
}

// Replaces character spans with spaces while preserving newline characters so line numbers remain exact.
function maskRangesPreservingNewlines(content, ranges) {
  if (ranges.length === 0) return content;
  const sorted = [...ranges].sort((a, b) => a.pos - b.pos || a.end - b.end);
  const parts = [];
  let cursor = 0;

  for (const range of sorted) {
    const start = Math.max(cursor, range.pos);
    const end = Math.max(start, range.end);
    if (start > cursor) {
      parts.push(content.slice(cursor, start));
    }
    if (end > start) {
      parts.push(content.slice(start, end).replace(/[^\n]/g, " "));
    }
    cursor = Math.max(cursor, end);
  }

  if (cursor < content.length) {
    parts.push(content.slice(cursor));
  }
  return parts.join("");
}

// Strips real TS/TSX/JSX comments from an already-parsed SourceFile while preserving line numbers.
function stripCommentsFromSourceFile(sf, content) {
  const ranges = [];
  const stack = [sf];

  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if (node.kind === ts.SyntaxKind.JsxText) continue;
    const children = node.getChildren(sf);
    if (children.length === 0) {
      for (const range of ts.getLeadingCommentRanges(content, node.pos) ?? []) {
        ranges.push(range);
      }
      for (const range of ts.getTrailingCommentRanges(content, node.end) ??
        []) {
        ranges.push(range);
      }
      continue;
    }
    for (let i = children.length - 1; i >= 0; i -= 1) {
      stack.push(children[i]);
    }
  }

  return maskRangesPreservingNewlines(content, ranges);
}

// Strips real TS/TSX/JSX comments via the TypeScript CST while keeping JSX prose and string/regex literals intact.
export function stripTsAndJsxComments(filePath, content) {
  if (!content.includes("//") && !content.includes("/*")) {
    return content;
  }
  const sf = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  return stripCommentsFromSourceFile(sf, content);
}

// Strips CSS block comments while preserving quoted strings and newline positions.
export function stripCssComments(content) {
  if (!content.includes("/*")) {
    return content;
  }
  const ranges = [];
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < content.length) {
        if (content[i] === "\\" && i + 1 < content.length) {
          i += 2;
          continue;
        }
        if (content[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "/" && content[i + 1] === "*") {
      const pos = i;
      i += 2;
      while (
        i < content.length &&
        !(content[i] === "*" && content[i + 1] === "/")
      ) {
        i += 1;
      }
      i = i < content.length ? i + 2 : content.length;
      ranges.push({ pos, end: i });
      continue;
    }
    i += 1;
  }
  return maskRangesPreservingNewlines(content, ranges);
}

// Formats a single design-system violation relative to `rootDir`.
function formatViolation(rootDir, file, line, rule, match) {
  const rel = path.relative(rootDir, file).split(path.sep).join("/");
  const token = match.replace(/^[\s"'`]+/, "").trim();
  return `${rel}:${line} [${rule}] ${token}`;
}

// Finds raw HTML `<button>` JSX elements in a parsed TypeScript SourceFile so comments and strings are ignored.
function collectRawButtonViolations(rootDir, file, sf, violations) {
  const visit = (node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "button"
    ) {
      const lineNo =
        sf.getLineAndCharacterOfPosition(node.tagName.getStart(sf)).line + 1;
      violations.push(
        formatViolation(rootDir, file, lineNo, "no-raw-button", "<button>"),
      );
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// Scans one comment-stripped TS/TSX UI file for disallowed typography, color classes, and raw `<button>` elements.
function checkScriptFile(rootDir, file, violations) {
  const raw = fs.readFileSync(file, "utf8");
  const hasComments = raw.includes("//") || raw.includes("/*");
  const needsButtonScan = file.endsWith(".tsx") && raw.includes("<button");
  const sf =
    hasComments || needsButtonScan
      ? ts.createSourceFile(file, raw, ts.ScriptTarget.Latest, true)
      : null;
  const stripped =
    hasComments && sf ? stripCommentsFromSourceFile(sf, raw) : raw;
  const lines = stripped.split(/\r?\n/);

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    for (const [rule, pattern] of SCRIPT_RULES) {
      for (const match of line.matchAll(pattern)) {
        violations.push(formatViolation(rootDir, file, lineNo, rule, match[0]));
      }
    }
  });
  if (needsButtonScan && sf) {
    collectRawButtonViolations(rootDir, file, sf, violations);
  }
}

// Verifies no CSS file outside `App.css` redeclares custom design tokens.
function checkCssFile(rootDir, file, tokenSource, violations) {
  if (file === tokenSource) return;
  const stripped = stripCssComments(fs.readFileSync(file, "utf8"));
  for (const match of stripped.matchAll(CSS_TOKEN_DECL)) {
    const tokenOffset = match.index + match[0].indexOf(match[1]);
    const lineNo = stripped.slice(0, tokenOffset).split(/\r?\n/).length;
    violations.push(
      formatViolation(rootDir, file, lineNo, "single-token-source", match[1]),
    );
  }
}

// Validates all DESIGN.md static rules under `rootDir` and returns a structured result object.
export function validateDesignTokens(rootDir = process.cwd()) {
  const resolvedRoot = path.resolve(rootDir);
  const uiRoot = path.join(resolvedRoot, "apps", "desktop", "ui");
  if (!fs.existsSync(uiRoot)) {
    return { ok: true, violations: [], stats: { scannedFiles: 0 } };
  }

  const generatedUiDir = path.join(uiRoot, "components", "ui");
  const tokenSource = path.join(uiRoot, "App.css");
  const violations = [];
  let scannedFiles = 0;

  for (const file of walkFiles(uiRoot, generatedUiDir)) {
    if (file.endsWith(".tsx") || file.endsWith(".ts")) {
      scannedFiles += 1;
      checkScriptFile(resolvedRoot, file, violations);
    } else if (file.endsWith(".css")) {
      scannedFiles += 1;
      checkCssFile(resolvedRoot, file, tokenSource, violations);
    }
  }

  return { ok: violations.length === 0, violations, stats: { scannedFiles } };
}

// Executes the DESIGN.md checker CLI and exits non-zero when violations exist.
function runCli() {
  const result = validateDesignTokens(process.cwd());
  if (!result.ok) {
    console.error("DESIGN.md static check failed:");
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log("DESIGN.md static check passed.");
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
