/**
 * Enforces DESIGN.md static rules across hand-written desktop UI code.
 * Blocks duplicate CSS token declarations, raw color literals, ad-hoc opacity tokens, and built-in text-* sizes.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const UI_ROOT = path.resolve("apps/desktop/ui");
const GENERATED_UI_DIR = path.join(UI_ROOT, "components", "ui");
const TOKEN_SOURCE = path.join(UI_ROOT, "App.css");

const BUILTIN_TEXT_SIZE =
  /(?:^|[\s"'`])(?:[a-z0-9-]+:)*text-(?:xs|sm|base|lg|xl|[2-9]xl|\[[^\]]+\])(?=[\s"'`]|$)/g;
const RAW_PALETTE_CLASS =
  /(?:^|[\s"'`])(?:[a-z0-9-]+:)*(?:bg|text|border|ring)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d+(?:\/\d+)?(?=[\s"'`]|$)/g;
const ADHOC_OPACITY_CLASS =
  /(?:^|[\s"'`])(?:[a-z0-9-]+:)*(?:bg|text|border|ring)-(?:white|black|[a-z-]+)\/\d+(?=[\s"'`]|$)/g;
const RAW_COLOR_LITERAL =
  /#[0-9a-fA-F]{3,8}\b|\b(?:oklch|rgb|rgba|hsl|hsla)\(/g;
const CSS_TOKEN_DECL = /^\s*(--[a-z0-9-]+)\s*:/gm;

const violations = [];

// Recursively collects source files under a directory while skipping CLI-generated primitives.
function walkFiles(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (full === GENERATED_UI_DIR) continue;
    if (entry.isDirectory()) {
      result.push(...walkFiles(full));
    } else if (entry.isFile()) {
      result.push(full);
    }
  }
  return result;
}

// Records a formatted design-system violation for final reporting.
function report(file, line, rule, match) {
  violations.push(
    `${path.relative(process.cwd(), file)}:${line} [${rule}] ${match.trim()}`,
  );
}

// Scans a TSX/TS UI file for disallowed typography and color classes.
function checkScriptFile(file) {
  const lines = fs.readFileSync(file, "utf8").split(/\r?\n/);
  lines.forEach((line, index) => {
    const lineNo = index + 1;
    for (const match of line.matchAll(BUILTIN_TEXT_SIZE)) {
      report(file, lineNo, "text-ui-only", match[0]);
    }
    for (const match of line.matchAll(RAW_PALETTE_CLASS)) {
      report(file, lineNo, "semantic-token-only", match[0]);
    }
    for (const match of line.matchAll(ADHOC_OPACITY_CLASS)) {
      report(file, lineNo, "no-adhoc-opacity", match[0]);
    }
    for (const match of line.matchAll(RAW_COLOR_LITERAL)) {
      report(file, lineNo, "no-raw-color", match[0]);
    }
  });
}

// Verifies no CSS file outside App.css redeclares custom design tokens.
function checkCssFile(file) {
  if (file === TOKEN_SOURCE) return;
  const content = fs.readFileSync(file, "utf8");
  for (const match of content.matchAll(CSS_TOKEN_DECL)) {
    const lineNo = content.slice(0, match.index).split(/\r?\n/).length;
    report(file, lineNo, "single-token-source", match[1]);
  }
}

for (const file of walkFiles(UI_ROOT)) {
  if (file.endsWith(".tsx") || file.endsWith(".ts")) {
    checkScriptFile(file);
  } else if (file.endsWith(".css")) {
    checkCssFile(file);
  }
}

if (violations.length > 0) {
  console.error("DESIGN.md static check failed:");
  for (const violation of violations) {
    console.error(`  - ${violation}`);
  }
  process.exit(1);
}

console.log("DESIGN.md static check passed.");
