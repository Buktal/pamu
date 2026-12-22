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

import { parse as parseToml } from "smol-toml";
import ts from "typescript";

import {
  stripRustCommentsAndStrings,
  toPosixRel,
} from "./contracts-symmetry/rust.mjs";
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
  "xtask/src",
  "scripts",
];

const EXCLUDED_DIR_NAMES = new Set([
  "node_modules",
  "dist",
  "target",
  ".cache",
  ".stage",
]);
const EXCLUDED_REL_DIRS = new Set([
  "packages/contracts",
  "apps/desktop/ui/components/ui",
  "scripts/test",
]);
const PACKAGE_TEST_DIR_PATTERN = /^packages\/[^/]+\/test$/;
const PROD_EXTENSIONS = new Set([".ts", ".tsx", ".rs", ".js", ".mjs", ".css"]);
const FORBIDDEN_TS_TEST_FILE =
  /(?:\.(?:test|spec)\.(?:ts|tsx|js|mjs)|^testing\.(?:ts|tsx|js|mjs))$/;
const DELIMITER_PAIRS = { "(": ")", "[": "]", "{": "}" };
const RUST_CFG_ATTR_HEADER =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*cfg(?:_attr)?\s*\(/;
const RUST_EXACT_CFG_TEST_BODY = /^\s*cfg\s*\(\s*test\s*\)\s*$/;
const RUST_CFG_MACRO_PATTERN = /(?:^|[^A-Za-z0-9_])cfg!\s*([([{])/g;
const RUST_TEST_IDENT = /\btest\b/;
const RUST_TEST_ATTR = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*test\s*(?:\(|$)/;
const OUT_OF_LINE_RUST_MOD =
  /^(?:pub(?:\([^)]*\))?\s+)?mod\s+[a-zA-Z_][a-zA-Z0-9_]*\s*;/;
const RUST_ENTRY_FILES = new Set(["mod.rs", "lib.rs"]);

// Returns whether a directory path is an allowed crate-root Rust integration `tests/` directory.
function isRustCrateTestsDir(rootDir, relPosixDir) {
  if (!relPosixDir.startsWith("core/") || isRustSrcPath(relPosixDir)) {
    return false;
  }
  const parentJsManifest = path.resolve(
    rootDir,
    path.posix.dirname(relPosixDir),
    "package.json",
  );
  return !fs.existsSync(parentJsManifest);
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
    relPosixPath.startsWith("apps/desktop/src-tauri/src/") ||
    relPosixPath === "xtask/src" ||
    relPosixPath.startsWith("xtask/src/")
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
    PACKAGE_TEST_DIR_PATTERN.test(relPosixDir) ||
    relPosixDir === "tests/fixtures" ||
    relPosixDir.endsWith("/tests/fixtures")
  );
}

// Counts total lines in a hand-written production source file.
export function countProductionLines(content) {
  if (content.length === 0) return 0;
  return content.replace(/\r?\n$/, "").split(/\r?\n/).length;
}

// Finds the matching closing delimiter index for `(`, `[`, or `{` at `openIndex` in stripped Rust source.
function findClosingDelimiter(source, openIndex) {
  const open = source[openIndex];
  const close = DELIMITER_PAIRS[open];
  if (!close) return -1;
  let depth = 0;
  for (let i = openIndex; i < source.length; i += 1) {
    if (source[i] === open) {
      depth += 1;
    } else if (source[i] === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Returns the 1-based line number for a character offset in a newline-preserved source string.
function lineNumberAt(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === "\n") line += 1;
  }
  return line;
}

// Checks whether `cleaned` at `startIndex` is followed (across whitespace and outer attributes) by `mod <name>;`.
function isFollowedByOutOfLineMod(cleaned, startIndex) {
  let cursor = startIndex;
  while (cursor < cleaned.length) {
    while (cursor < cleaned.length && /\s/.test(cleaned[cursor])) {
      cursor += 1;
    }
    if (cleaned[cursor] === "#" && cleaned[cursor + 1] === "[") {
      const closeIdx = findClosingDelimiter(cleaned, cursor + 1);
      if (closeIdx === -1) return false;
      cursor = closeIdx + 1;
      continue;
    }
    return OUT_OF_LINE_RUST_MOD.test(cleaned.slice(cursor));
  }
  return false;
}

// Returns 1-based line numbers of disallowed `#[cfg(...test...)]`, `#[cfg_attr(...test...)]`, and `cfg!(...test...)`
// forms in a production Rust file. Only outer `#[cfg(test)]` attached to an out-of-line `mod <name>;` in `mod.rs`/`lib.rs` is allowed.
export function findDisallowedRustCfgTestLines(fileName, content) {
  if (content.length === 0) return [];
  const cleaned = stripRustCommentsAndStrings(content);
  const violationLines = new Set();
  const isEntryFile = RUST_ENTRY_FILES.has(fileName);

  for (let i = 0; i < cleaned.length; i += 1) {
    if (cleaned[i] !== "#") continue;
    let isInner = false;
    let openBracket = -1;
    if (cleaned[i + 1] === "[") {
      openBracket = i + 1;
    } else if (cleaned[i + 1] === "!" && cleaned[i + 2] === "[") {
      isInner = true;
      openBracket = i + 2;
    } else {
      continue;
    }

    const closeBracket = findClosingDelimiter(cleaned, openBracket);
    if (closeBracket === -1) continue;
    const body = cleaned.slice(openBracket + 1, closeBracket);
    if (RUST_TEST_ATTR.test(body)) {
      violationLines.add(lineNumberAt(cleaned, i));
      i = closeBracket;
    } else if (RUST_CFG_ATTR_HEADER.test(body) && RUST_TEST_IDENT.test(body)) {
      const allowed =
        !isInner &&
        isEntryFile &&
        RUST_EXACT_CFG_TEST_BODY.test(body) &&
        isFollowedByOutOfLineMod(cleaned, closeBracket + 1);
      if (!allowed) {
        violationLines.add(lineNumberAt(cleaned, i));
      }
      i = closeBracket;
    }
  }

  for (const match of cleaned.matchAll(RUST_CFG_MACRO_PATTERN)) {
    const delimPos = match.index + match[0].length - 1;
    const closePos = findClosingDelimiter(cleaned, delimPos);
    const body =
      closePos === -1
        ? cleaned.slice(delimPos + 1)
        : cleaned.slice(delimPos + 1, closePos);
    if (RUST_TEST_IDENT.test(body)) {
      const cfgStart = match.index + match[0].indexOf("cfg!");
      violationLines.add(lineNumberAt(cleaned, cfgStart));
    }
  }

  return [...violationLines].sort((a, b) => a - b);
}

// Extracts module import/export specifiers with 1-based line numbers using the TypeScript compiler AST.
export function extractTsImports(content, fileName = "module.tsx") {
  const scriptKind =
    fileName.endsWith(".tsx") || fileName.endsWith(".jsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(
    fileName,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const imports = [];
  const visit = (node) => {
    let specifierNode = null;
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifierNode = node.moduleSpecifier;
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteralLike(node.argument.literal)
    ) {
      specifierNode = node.argument.literal;
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifierNode = node.moduleReference.expression;
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const firstArg = node.arguments[0];
      const isDynamicImport =
        node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequireCall =
        ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (
        (isDynamicImport || isRequireCall) &&
        ts.isStringLiteralLike(firstArg)
      ) {
        specifierNode = firstArg;
      }
    }
    if (specifierNode) {
      const line =
        sf.getLineAndCharacterOfPosition(specifierNode.getStart(sf)).line + 1;
      imports.push({ specifier: specifierNode.text, line });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return imports;
}

// Resolves a TS specifier to a path relative to `apps/desktop/ui` when it targets the UI alias or a relative path.
function resolveUiRelativeTarget(relPosixFile, specifier) {
  if (specifier.startsWith("@/")) {
    return path.posix.normalize(specifier.slice(2));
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

  for (const { specifier, line } of extractTsImports(content, relPosixFile)) {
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

  for (const { specifier, line } of extractTsImports(content, relPosixFile)) {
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
    crateName === "pamu-platform" ||
    crateName === "pamu-agent-runtime" ||
    crateName === "pamu" ||
    crateName === "pamu-adapters" ||
    crateName === "pamu-runtime-testing" ||
    crateName.startsWith("pamu-adapter-")
  );
}

// Returns whether a Cargo crate name is forbidden as a dependency of `core/platform`.
function isForbiddenPlatformDep(crateName) {
  return crateName === "pamu" || crateName.startsWith("pamu-");
}

// Returns whether a Cargo crate name is forbidden as a dependency of `core/runtime`.
function isForbiddenRuntimeDep(crateName) {
  return (
    crateName === "pamu" ||
    crateName === "pamu-adapters" ||
    crateName.startsWith("pamu-adapter-")
  );
}

// Validates that a Cargo manifest does not declare any crate matched by `isForbidden`.
function checkManifestForbiddenDeps(manifestContent, relPath, isForbidden) {
  let manifest;
  try {
    manifest = parseToml(manifestContent);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return [`${relPath}:1 [unidirectional-dep] invalid Cargo.toml: ${message}`];
  }
  const violations = [];
  const checkTable = (table, sectionLabel) => {
    if (!table || typeof table !== "object" || Array.isArray(table)) return;
    for (const [depName, spec] of Object.entries(table)) {
      const targetCrate =
        spec && typeof spec === "object" && typeof spec.package === "string"
          ? spec.package
          : depName;
      if (isForbidden(depName) || isForbidden(targetCrate)) {
        violations.push(
          `${relPath}:1 [unidirectional-dep] ${sectionLabel} cannot depend on "${targetCrate}"`,
        );
      }
    }
  };
  checkTable(manifest.dependencies, "[dependencies]");
  checkTable(manifest["dev-dependencies"], "[dev-dependencies]");
  checkTable(manifest["build-dependencies"], "[build-dependencies]");
  if (manifest.target && typeof manifest.target === "object") {
    for (const [cfg, cfgTable] of Object.entries(manifest.target)) {
      if (!cfgTable || typeof cfgTable !== "object") continue;
      checkTable(cfgTable.dependencies, `[target.${cfg}.dependencies]`);
      checkTable(
        cfgTable["dev-dependencies"],
        `[target.${cfg}.dev-dependencies]`,
      );
      checkTable(
        cfgTable["build-dependencies"],
        `[target.${cfg}.build-dependencies]`,
      );
    }
  }
  return violations;
}

// Validates that `core/provider-api/Cargo.toml` does not depend on platform, runtime, adapter, or desktop crates.
export function checkProviderApiManifest(manifestContent, relPath) {
  return checkManifestForbiddenDeps(
    manifestContent,
    relPath,
    isForbiddenProviderApiDep,
  );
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
  const isRustTestExporter =
    fileName === "contracts_export.rs" || relDir.endsWith("/contracts_export");
  if (isRust && isRustSrcPath(relDir) && !isRustTestExporter) {
    for (const line of findDisallowedRustCfgTestLines(fileName, content)) {
      violations.push(
        `${relPath}:${line} [test-isolation] #[cfg(...test...)] is forbidden in production Rust source (only out-of-line #[cfg(test)] mod <name>; in mod.rs/lib.rs is allowed)`,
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
  let hasSubdirs = false;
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
        if (isRustCrateTestsDir(rootDir, relPath)) continue;
      }
      if (entry.name === "__tests__") {
        violations.push(
          `${relPath} [test-isolation] __tests__/ directory is forbidden inside production source tree`,
        );
        continue;
      }
      hasSubdirs = true;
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

  const hasSiblingProdFiles = prodFiles.length > 1 || hasSubdirs;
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

  const manifestChecks = [
    ["core/provider-api/Cargo.toml", isForbiddenProviderApiDep],
    ["core/platform/Cargo.toml", isForbiddenPlatformDep],
    ["core/runtime/Cargo.toml", isForbiddenRuntimeDep],
  ];
  for (const [relManifest, isForbidden] of manifestChecks) {
    const absManifest = path.resolve(rootDir, relManifest);
    if (!fs.existsSync(absManifest)) continue;
    const manifestContent = fs.readFileSync(absManifest, "utf8");
    violations.push(
      ...checkManifestForbiddenDeps(manifestContent, relManifest, isForbidden),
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
