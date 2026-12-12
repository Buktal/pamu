/**
 * Enforces statically verifiable architecture and structure constraints from AGENTS.md:
 * 1. Test physical isolation across TS/JS production trees and Rust `src/` trees.
 * 2. Hand-written production file size hard cap (<= 800 lines across TS/TSX/RS/JS/MJS/CSS).
 * 3. Flat directory production file hard cap (<= 15 direct production files per directory).
 * 4. Unidirectional dependency boundaries for `apps/desktop/ui/lib/`, `apps/desktop/ui/state/`,
 *    and `core/provider-api/Cargo.toml`.
 */
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  inspectTsCodeRules,
  MAX_FN_LINES,
  MAX_UI_INDEX_FN_LINES,
} from "./structure-code-rules.mjs";

export { MAX_FN_LINES, MAX_UI_INDEX_FN_LINES };
export const MAX_PROD_FILE_LINES = 800;
export const MAX_DIR_PROD_FILES = 15;
export const SCAN_ROOTS = [
  "apps/desktop/ui",
  "packages",
  "core",
  "apps/desktop/src-tauri/src",
  "scripts",
];

const EXCLUDED_DIR_NAMES = new Set(["node_modules", "dist", "target"]);
const EXCLUDED_REL_DIRS = new Set([
  "packages/contracts",
  "apps/desktop/ui/components/ui",
  "scripts/test",
  "core/adapters/claude/bridge/test",
]);
const PROD_EXTENSIONS = new Set([".ts", ".tsx", ".rs", ".js", ".mjs", ".css"]);
const FORBIDDEN_TS_TEST_FILE =
  /(?:\.(?:test|spec)\.(?:ts|tsx|js|mjs)|^testing\.(?:ts|tsx|js|mjs))$/;
const RUST_CFG_TEST_ATTR = /^\s*#\[cfg\((?:test|all\(\s*test\b[^)]*\))\)\]/;
const INLINE_RUST_TEST_MOD =
  /^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+[a-zA-Z_][a-zA-Z0-9_]*\s*\{/;
const CARGO_DEP_SECTION = /(?:^|\.)(?:dev-|build-)?dependencies$/;
const CARGO_DEP_SUBTABLE =
  /(?:^|\.)(?:dev-|build-)?dependencies\.([a-zA-Z0-9_-]+)$/;

// Converts an absolute path to a POSIX-style path relative to `rootDir`.
function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

// Returns whether a directory path is an allowed crate-root Rust integration `tests/` directory.
function isRustCrateTestsDir(relPosixDir) {
  return (
    relPosixDir === "apps/desktop/src-tauri/tests" ||
    (relPosixDir.startsWith("core/") && !isRustSrcPath(relPosixDir))
  );
}

// Returns whether a filename is a test or test-helper file forbidden inside production trees.
export function isForbiddenTsTestFile(fileName) {
  return FORBIDDEN_TS_TEST_FILE.test(fileName);
}

// Returns whether a filename is a hand-written production source file.
export function isProductionSourceFile(fileName) {
  const ext = path.extname(fileName);
  if (!PROD_EXTENSIONS.has(ext)) return false;
  if (
    isForbiddenTsTestFile(fileName) ||
    fileName.endsWith(".d.ts") ||
    fileName === "tests.rs" ||
    fileName.endsWith("_tests.rs")
  ) {
    return false;
  }
  return true;
}

// Returns whether a relative path is inside a Rust crate's `src/` source tree.
function isRustSrcPath(relPosixPath) {
  if (
    relPosixPath === "apps/desktop/src-tauri/src" ||
    relPosixPath.startsWith("apps/desktop/src-tauri/src/")
  ) {
    return true;
  }
  return (
    relPosixPath.startsWith("core/") && /(?:^|\/)src(?:\/|$)/.test(relPosixPath)
  );
}

// Returns whether a directory should be skipped during production structure scans.
function isExcludedDirectory(relPosixDir, dirName) {
  return (
    EXCLUDED_DIR_NAMES.has(dirName) ||
    EXCLUDED_REL_DIRS.has(relPosixDir) ||
    relPosixDir === "tests/fixtures" ||
    relPosixDir.endsWith("/tests/fixtures")
  );
}

// Counts total lines in a hand-written production source file.
export function countProductionLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

// Returns the 1-based line number of the first inline Rust `#[cfg(test)] mod <name> {` block, or null.
export function findInlineRustTestModLine(content) {
  if (content.length === 0) return null;
  const lines = content.replace(/\r?\n$/, "").split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const attrMatch = lines[i].match(RUST_CFG_TEST_ATTR);
    if (!attrMatch) continue;

    // Detect single-line forms such as `#[cfg(test)] mod tests {`.
    const remainder = lines[i].slice(attrMatch[0].length);
    if (INLINE_RUST_TEST_MOD.test(remainder)) {
      return i + 1;
    }

    let j = i + 1;
    while (j < lines.length) {
      const trimmed = lines[j].trim();
      if (
        trimmed === "" ||
        trimmed.startsWith("//") ||
        trimmed.startsWith("#[")
      ) {
        j += 1;
        continue;
      }
      break;
    }
    if (j < lines.length && INLINE_RUST_TEST_MOD.test(lines[j])) {
      return i + 1;
    }
  }
  return null;
}

// Replaces JS/TS line and block comments with spaces while preserving string literals and newline positions.
function stripTsComments(content) {
  let out = "";
  let i = 0;
  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < content.length) {
        const cur = content[i];
        out += cur;
        i += 1;
        if (cur === "\\" && i < content.length) {
          out += content[i];
          i += 1;
          continue;
        }
        if (cur === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < content.length && content[i] !== "\n") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i < content.length &&
        !(content[i] === "*" && content[i + 1] === "/")
      ) {
        out += content[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Extracts module import/export specifiers with 1-based line numbers from TypeScript source text.
export function extractTsImports(content) {
  const stripped = stripTsComments(content);
  const imports = [];
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /(?:^|[\n;])\s*import\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of stripped.matchAll(pattern)) {
      const line = stripped.slice(0, match.index).split("\n").length;
      imports.push({ specifier: match[1], line });
    }
  }
  return imports;
}

// Resolves a TS specifier to a path relative to `apps/desktop/ui` when it targets the UI alias or a relative path.
function resolveUiRelativeTarget(relPosixFile, specifier) {
  if (specifier.startsWith("@/")) {
    return specifier.slice(2);
  }
  if (specifier.startsWith(".")) {
    const fileRelToUi = relPosixFile.slice("apps/desktop/ui/".length);
    const dirRelToUi = path.posix.dirname(fileRelToUi);
    return path.posix.normalize(path.posix.join(dirRelToUi, specifier));
  }
  return null;
}

// Checks whether a UI-relative import target points into `features/`, `components/`, or `i18n/`.
function targetsForbiddenUiLayer(uiRelTarget) {
  return (
    uiRelTarget === "features" ||
    uiRelTarget.startsWith("features/") ||
    uiRelTarget === "components" ||
    uiRelTarget.startsWith("components/") ||
    uiRelTarget === "i18n" ||
    uiRelTarget.startsWith("i18n/")
  );
}

// Checks whether a file under `apps/desktop/ui/lib/` or `apps/desktop/ui/state/` violates UI layering.
function checkUiLayerImports(relPosixFile, content, violations) {
  const isLib = relPosixFile.startsWith("apps/desktop/ui/lib/");
  const isState = relPosixFile.startsWith("apps/desktop/ui/state/");
  if (!isLib && !isState) return;

  for (const { specifier, line } of extractTsImports(content)) {
    const uiTarget = resolveUiRelativeTarget(relPosixFile, specifier);
    if (!uiTarget || !targetsForbiddenUiLayer(uiTarget)) continue;

    violations.push(
      `${relPosixFile}:${line} [unidirectional-dep] disallowed import "${specifier}"`,
    );
  }
}

// Extracts the top-level feature domain segment from a UI-relative path (`features/<domain>/...`).
function extractFeatureDomain(uiRelPath) {
  if (!uiRelPath.startsWith("features/")) return null;
  const rest = uiRelPath.slice("features/".length);
  const slashIndex = rest.indexOf("/");
  const domain = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
  return domain.length > 0 ? domain : null;
}

// Enforces that sibling feature domains never import each other directly (only `features/shell/` composes domains).
function checkFeatureDomainImports(relPosixFile, content, violations) {
  if (!relPosixFile.startsWith("apps/desktop/ui/features/")) return;
  const sourceDomain = extractFeatureDomain(
    relPosixFile.slice("apps/desktop/ui/".length),
  );
  if (!sourceDomain || sourceDomain === "shell") return;

  for (const { specifier, line } of extractTsImports(content)) {
    const uiTarget = resolveUiRelativeTarget(relPosixFile, specifier);
    if (!uiTarget) continue;
    const targetDomain = extractFeatureDomain(uiTarget);
    if (!targetDomain || targetDomain === sourceDomain) continue;

    violations.push(
      `${relPosixFile}:${line} [feature-boundary] feature domain "${sourceDomain}" must not import sibling domain "${targetDomain}" ("${specifier}")`,
    );
  }
}

// Returns whether a Cargo crate name is forbidden as a dependency of `core/provider-api`.
function isForbiddenProviderApiDep(crateName) {
  return (
    crateName === "pamu-agent-runtime" ||
    crateName === "pamu" ||
    crateName === "pamu-adapters" ||
    crateName === "pamu-runtime-testing" ||
    crateName.startsWith("pamu-adapter-")
  );
}

// Validates that `core/provider-api/Cargo.toml` does not depend on runtime, adapter, or desktop crates.
export function checkProviderApiManifest(manifestContent, relPath) {
  const violations = [];
  const lines = manifestContent.split(/\r?\n/);
  let inDepSection = false;

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const stripped = rawLine.replace(/#.*$/, "").trim();
    if (!stripped) return;

    const sectionMatch = stripped.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      const section = sectionMatch[1].trim();
      const subtableMatch = section.match(CARGO_DEP_SUBTABLE);
      if (subtableMatch) {
        inDepSection = true;
        const depName = subtableMatch[1];
        if (isForbiddenProviderApiDep(depName)) {
          violations.push(
            `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${depName}"`,
          );
        }
        return;
      }
      inDepSection = CARGO_DEP_SECTION.test(section);
      return;
    }

    if (!inDepSection) return;
    const keyMatch = stripped.match(/^["']?([a-zA-Z0-9_-]+)["']?\s*=/);
    if (keyMatch && isForbiddenProviderApiDep(keyMatch[1])) {
      violations.push(
        `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${keyMatch[1]}"`,
      );
    }
    const pkgMatch = stripped.match(/\bpackage\s*=\s*["']([^"']+)["']/);
    if (pkgMatch && isForbiddenProviderApiDep(pkgMatch[1])) {
      violations.push(
        `${relPath}:${lineNo} [unidirectional-dep] core/provider-api must not depend on "${pkgMatch[1]}"`,
      );
    }
  });

  return violations;
}

// Checks a single production source file against test-isolation, size, UI layering, and AST code rules.
function inspectProductionFile(
  fullPath,
  relPath,
  relDir,
  fileName,
  hasSiblingProdFiles,
  violations,
) {
  const content = fs.readFileSync(fullPath, "utf8");
  const isRust = fileName.endsWith(".rs");
  if (isRust && isRustSrcPath(relDir)) {
    const inlineTestLine = findInlineRustTestModLine(content);
    if (inlineTestLine !== null) {
      violations.push(
        `${relPath}:${inlineTestLine} [test-isolation] inline Rust #[cfg(test)] mod block is forbidden; move unit tests to sibling tests.rs`,
      );
    }
  }
  const prodLines = countProductionLines(content);
  if (prodLines > MAX_PROD_FILE_LINES) {
    violations.push(
      `${relPath} [max-file-lines] ${prodLines} production lines exceeds hard cap of ${MAX_PROD_FILE_LINES}`,
    );
  }
  if (!isRust) {
    checkUiLayerImports(relPath, content, violations);
    checkFeatureDomainImports(relPath, content, violations);
    if (!fileName.endsWith(".css")) {
      violations.push(
        ...inspectTsCodeRules(relPath, fileName, content, hasSiblingProdFiles),
      );
    }
  }
}

// Recursively inspects directories for test-isolation, file-size, flat-directory-count, and layering rules.
function scanDirectory(rootDir, currentDir, violations, stats) {
  const relDir = toPosixRel(rootDir, currentDir);
  const entries = fs.readdirSync(currentDir, { withFileTypes: true });
  stats.scannedDirs += 1;

  const prodFiles = [];
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const relPath = toPosixRel(rootDir, fullPath);

    if (entry.isDirectory()) {
      if (isExcludedDirectory(relPath, entry.name)) continue;
      if (entry.name === "tests") {
        if (isRustSrcPath(relDir)) {
          violations.push(
            `${relPath} [test-isolation] nested tests/ directory is forbidden inside Rust src/; use module-level tests.rs or crate-root tests/`,
          );
          continue;
        }
        if (isRustCrateTestsDir(relPath)) continue;
      }
      if (entry.name === "__tests__") {
        violations.push(
          `${relPath} [test-isolation] __tests__/ directory is forbidden inside production source tree`,
        );
        continue;
      }
      scanDirectory(rootDir, fullPath, violations, stats);
      continue;
    }
    if (!entry.isFile()) continue;
    if (isForbiddenTsTestFile(entry.name)) {
      violations.push(
        `${relPath} [test-isolation] test or test-helper file is forbidden inside production source tree`,
      );
      continue;
    }
    if (isRustSrcPath(relDir) && entry.name.endsWith("_tests.rs")) {
      violations.push(
        `${relPath} [test-isolation] split Rust test file is forbidden inside src/; consolidate into sibling tests.rs`,
      );
      continue;
    }
    if (!isProductionSourceFile(entry.name)) continue;

    prodFiles.push({ fullPath, relPath, fileName: entry.name });
  }

  const hasSiblingProdFiles = prodFiles.length > 1;
  for (const file of prodFiles) {
    stats.scannedFiles += 1;
    inspectProductionFile(
      file.fullPath,
      file.relPath,
      relDir,
      file.fileName,
      hasSiblingProdFiles,
      violations,
    );
  }

  if (prodFiles.length > MAX_DIR_PROD_FILES) {
    violations.push(
      `${relDir} [max-dir-files] ${prodFiles.length} direct production files exceeds hard cap of ${MAX_DIR_PROD_FILES}`,
    );
  }
}

// Runs all static structure checks against `rootDir` and returns a structured validation report.
export function validateStructure(rootDir = process.cwd(), options = {}) {
  const scanRoots = options.scanRoots ?? SCAN_ROOTS;
  const violations = [];
  const stats = { scannedFiles: 0, scannedDirs: 0 };

  for (const relRoot of scanRoots) {
    const absRoot = path.resolve(rootDir, relRoot);
    if (!fs.existsSync(absRoot)) continue;
    scanDirectory(rootDir, absRoot, violations, stats);
  }

  const providerApiManifest = path.resolve(
    rootDir,
    "core/provider-api/Cargo.toml",
  );
  if (fs.existsSync(providerApiManifest)) {
    const manifestContent = fs.readFileSync(providerApiManifest, "utf8");
    violations.push(
      ...checkProviderApiManifest(
        manifestContent,
        "core/provider-api/Cargo.toml",
      ),
    );
  }

  return { ok: violations.length === 0, violations, stats };
}

// Executes the CLI entry point against the current working directory.
function runCli() {
  const result = validateStructure(process.cwd());
  if (!result.ok) {
    console.error("Structure static check failed:");
    for (const violation of result.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }
  console.log(
    `Structure static check passed (${result.stats.scannedFiles} files across ${result.stats.scannedDirs} directories).`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
