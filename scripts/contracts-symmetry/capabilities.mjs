/**
 * Verifies single-source integrity for provider capability baselines and default driver accent colors
 * across Rust (`core/provider-api/src/instances/mod.rs` and `core/provider-api/src/adapter.rs`),
 * generated `@pamu/contracts` (`packages/contracts/constants.ts`), desktop UI production code,
 * and Rust adapter, runtime, and host crates.
 *
 * Mirrored Rust sources:
 * - `ProviderCapabilities` field keys: `core/provider-api/src/adapter.rs`
 * - `ProviderDriverKind` & `ProviderAccentColor`: `core/provider-api/src/instances/mod.rs`
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import {
  DRIVER_VARIANT_TO_KEY,
  parseRustDriverBaselines,
  RUST_INSTANCES_REL,
  stripRustCommentsAndStrings,
  toPosixRel,
  walkMatchingFiles,
} from "./rust.mjs";

export const CONTRACTS_CONSTANTS_REL = "packages/contracts/constants.ts";
export const UI_PROVIDER_DRIVERS_REL = "apps/desktop/ui/lib/providerDrivers.ts";

// Only generic ACP's initialize handshake dynamically builds a negotiated ProviderCapabilities struct.
export const ALLOWED_RUST_CAPABILITIES_LITERALS = new Set([
  "core/adapters/acp/src/flavor.rs",
]);

const DRIVER_KEYS = new Set(Object.values(DRIVER_VARIANT_TO_KEY));
const ACCENT_COLOR_VARIANTS = [
  "Blue",
  "Emerald",
  "Amber",
  "Rose",
  "Violet",
  "Cyan",
  "Orange",
  "Slate",
];
const ACCENT_COLOR_VALUES = new Set(
  ACCENT_COLOR_VARIANTS.map((variant) => variant.toLowerCase()),
);
const RUST_ACCENT_VARIANT_RE = new RegExp(
  `\\bProviderAccentColor::(?:${ACCENT_COLOR_VARIANTS.join("|")})\\b`,
  "g",
);

const CAPABILITY_KEYS = new Set([
  "textStreaming",
  "toolProgress",
  "interrupt",
  "approval",
  "question",
  "resume",
  "imageInline",
  "pdfInline",
  "maxInlineAttachmentBytes",
  "maxInlineTotalBytes",
  "modelCatalog",
  "slashCommands",
  "hotSwitchModel",
  "hotSwitchPermission",
  "compact",
  "compactCustomInstructions",
  "forkSession",
  "forkAtTurn",
  "listNativeSessions",
  "subagents",
  "subagentCancel",
  "contextUsage",
  "dynamicCapabilities",
]);

const RUST_SCAN_ROOTS = [
  "core/adapters",
  "core/runtime/src",
  "apps/desktop/src-tauri/src",
];

// Extracts the static string key from a TypeScript object literal property name node.
function getPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) {
    return nameNode.text;
  }
  return null;
}

// Evaluates a pure JSON-like TypeScript AST literal expression into a plain JS value.
function evalTsLiteral(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (node.kind === ts.SyntaxKind.NullKeyword) return null;
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) {
    return evalTsLiteral(node.expression);
  }
  if (ts.isObjectLiteralExpression(node)) {
    const obj = {};
    for (const prop of node.properties) {
      if (!ts.isPropertyAssignment(prop)) {
        throw new Error(
          "Expected plain property assignment in contracts constant",
        );
      }
      const key = getPropertyKeyName(prop.name);
      if (!key) {
        throw new Error("Expected static property key in contracts constant");
      }
      obj[key] = evalTsLiteral(prop.initializer);
    }
    return obj;
  }
  throw new Error(
    `Unsupported AST node in contracts constant: ${ts.SyntaxKind[node.kind]}`,
  );
}

// Parses `DEFAULT_DRIVER_ACCENT_COLOR` and `DEFAULT_DRIVER_CAPABILITIES` from `packages/contracts/constants.ts`.
export function parseTsContractDriverBaselines(source) {
  const sf = ts.createSourceFile(
    "constants.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  let accents = null;
  let capabilities = null;

  for (const stmt of sf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
      if (decl.name.text === "DEFAULT_DRIVER_ACCENT_COLOR") {
        accents = evalTsLiteral(decl.initializer);
      } else if (decl.name.text === "DEFAULT_DRIVER_CAPABILITIES") {
        capabilities = evalTsLiteral(decl.initializer);
      }
    }
  }

  if (!accents || !capabilities) {
    throw new Error(
      `Missing DEFAULT_DRIVER_ACCENT_COLOR or DEFAULT_DRIVER_CAPABILITIES in ${CONTRACTS_CONSTANTS_REL}`,
    );
  }
  return { accents, capabilities };
}

// Returns whether an AST node is a primitive capability value literal (boolean, number, or null).
function isCapabilityValueLiteral(node) {
  if (
    node.kind === ts.SyntaxKind.TrueKeyword ||
    node.kind === ts.SyntaxKind.FalseKeyword ||
    node.kind === ts.SyntaxKind.NullKeyword ||
    ts.isNumericLiteral(node)
  ) {
    return true;
  }
  if (ts.isAsExpression(node) || ts.isParenthesizedExpression(node)) {
    return isCapabilityValueLiteral(node.expression);
  }
  return false;
}

// Unwraps parentheses and TypeScript type assertions around an expression.
function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isTypeAssertionExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

// Checks whether an object literal is a hand-written ProviderCapabilities or driver accent map.
function inspectUiObjectLiteral(node, sf, relPath, violations) {
  let capPrimitiveCount = 0;
  let driverAccentCount = 0;

  for (const prop of node.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropertyKeyName(prop.name);
    if (!key) continue;
    const value = unwrapExpression(prop.initializer);

    if (CAPABILITY_KEYS.has(key) && isCapabilityValueLiteral(value)) {
      capPrimitiveCount += 1;
    }
    if (
      DRIVER_KEYS.has(key) &&
      value &&
      ts.isStringLiteralLike(value) &&
      ACCENT_COLOR_VALUES.has(value.text)
    ) {
      driverAccentCount += 1;
    }
  }

  const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  if (capPrimitiveCount >= 3) {
    violations.push({
      rule: "single-source-capabilities",
      file: relPath,
      line,
      message:
        "Hand-written ProviderCapabilities literal in UI production code; import DEFAULT_DRIVER_CAPABILITIES from @pamu/contracts",
    });
  }
  if (driverAccentCount >= 3) {
    violations.push({
      rule: "single-source-accent-colors",
      file: relPath,
      line,
      message:
        "Hand-written driver default accent color map in UI production code; import DEFAULT_DRIVER_ACCENT_COLOR from @pamu/contracts",
    });
  }
}

// Verifies Rust <-> generated TS parity for accent colors and baseline capabilities.
function checkRustToContractsParity(rootDir, violations) {
  const rustPath = path.join(rootDir, RUST_INSTANCES_REL);
  const tsPath = path.join(rootDir, CONTRACTS_CONSTANTS_REL);

  if (!fs.existsSync(rustPath) || !fs.existsSync(tsPath)) {
    violations.push({
      rule: "single-source-contracts-missing",
      file: !fs.existsSync(rustPath)
        ? RUST_INSTANCES_REL
        : CONTRACTS_CONSTANTS_REL,
      line: 1,
      message:
        "Required Rust single-source or generated contracts file is missing",
    });
    return;
  }

  let rustBaselines;
  let tsBaselines;
  let parsingFile = RUST_INSTANCES_REL;
  try {
    rustBaselines = parseRustDriverBaselines(fs.readFileSync(rustPath, "utf8"));
    parsingFile = CONTRACTS_CONSTANTS_REL;
    tsBaselines = parseTsContractDriverBaselines(
      fs.readFileSync(tsPath, "utf8"),
    );
  } catch (err) {
    violations.push({
      rule: "single-source-parse-error",
      file: parsingFile,
      line: 1,
      message: err instanceof Error ? err.message : String(err),
    });
    return;
  }

  const allDrivers = [
    ...new Set([
      ...Object.keys(rustBaselines.accents),
      ...Object.keys(tsBaselines.accents),
      ...Object.keys(rustBaselines.capabilities),
      ...Object.keys(tsBaselines.capabilities),
    ]),
  ].sort();

  for (const driver of allDrivers) {
    if (rustBaselines.accents[driver] !== tsBaselines.accents[driver]) {
      violations.push({
        rule: "single-source-accent-parity",
        file: CONTRACTS_CONSTANTS_REL,
        line: 1,
        message: `DEFAULT_DRIVER_ACCENT_COLOR.${driver} (${String(tsBaselines.accents[driver])}) drifted from Rust single source (${String(rustBaselines.accents[driver])})`,
      });
    }
    const rustCaps = rustBaselines.capabilities[driver];
    const tsCaps = tsBaselines.capabilities[driver];
    if (
      !rustCaps ||
      !tsCaps ||
      JSON.stringify(Object.entries(rustCaps).sort()) !==
        JSON.stringify(Object.entries(tsCaps).sort())
    ) {
      violations.push({
        rule: "single-source-capability-parity",
        file: CONTRACTS_CONSTANTS_REL,
        line: 1,
        message: `DEFAULT_DRIVER_CAPABILITIES.${driver} drifted from Rust baseline_capabilities(); run \`bun run build:contracts\``,
      });
    }
  }
}

// Verifies `ui/lib/providerDrivers.ts` imports baseline constants directly from `@pamu/contracts`.
function checkUiProviderDriversImports(rootDir, violations) {
  const filePath = path.join(rootDir, UI_PROVIDER_DRIVERS_REL);
  if (!fs.existsSync(filePath)) {
    violations.push({
      rule: "single-source-ui-facade",
      file: UI_PROVIDER_DRIVERS_REL,
      line: 1,
      message: "Shared UI providerDrivers facade is missing",
    });
    return;
  }

  const sf = ts.createSourceFile(
    filePath,
    fs.readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const importedFromContracts = new Set();
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteralLike(stmt.moduleSpecifier) &&
      stmt.moduleSpecifier.text === "@pamu/contracts" &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const el of stmt.importClause.namedBindings.elements) {
        importedFromContracts.add((el.propertyName ?? el.name).text);
      }
    }
  }

  for (const required of [
    "DEFAULT_DRIVER_ACCENT_COLOR",
    "DEFAULT_DRIVER_CAPABILITIES",
  ]) {
    if (!importedFromContracts.has(required)) {
      violations.push({
        rule: "single-source-ui-facade",
        file: UI_PROVIDER_DRIVERS_REL,
        line: 1,
        message: `${UI_PROVIDER_DRIVERS_REL} must import ${required} from "@pamu/contracts"`,
      });
    }
  }
}

// Scans UI production TS/TSX files for hand-written capability or driver accent color maps.
function checkUiNoHandwrittenDrift(rootDir, violations) {
  const uiFiles = walkMatchingFiles(
    path.join(rootDir, "apps/desktop/ui"),
    (name, fullPath) =>
      (name.endsWith(".ts") || name.endsWith(".tsx")) &&
      !toPosixRel(rootDir, fullPath).startsWith(
        "apps/desktop/ui/components/ui/",
      ),
    new Set(["node_modules", "dist"]),
  );

  for (const fullPath of uiFiles) {
    const relPath = toPosixRel(rootDir, fullPath);
    const sf = ts.createSourceFile(
      fullPath,
      fs.readFileSync(fullPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        inspectUiObjectLiteral(node, sf, relPath, violations);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}

// Inspects one cleaned Rust production source file for unauthorized capabilities or accent variants.
function inspectRustSourceFile(
  cleaned,
  relPath,
  allowedLiterals,
  matchedAllowlist,
  violations,
) {
  const literalRe = /\bProviderCapabilities\s*\{/g;
  let match = literalRe.exec(cleaned);
  while (match !== null) {
    const stmtBoundary = Math.max(
      cleaned.lastIndexOf(";", match.index),
      cleaned.lastIndexOf("{", match.index),
      cleaned.lastIndexOf("}", match.index),
    );
    const prefix = cleaned.slice(stmtBoundary + 1, match.index);
    const isHeaderType =
      /->\s*(?:[A-Za-z_][A-Za-z0-9_]*::)*$/.test(prefix) ||
      /\b(?:impl|trait|struct)\b/.test(prefix);
    if (!isHeaderType) {
      if (allowedLiterals.has(relPath)) {
        matchedAllowlist.add(relPath);
      } else {
        const line = cleaned.slice(0, match.index).split("\n").length;
        violations.push({
          rule: "single-source-rust-capabilities",
          file: relPath,
          line,
          message:
            "Hand-written ProviderCapabilities struct literal outside core/provider-api single source; delegate to ProviderDriverKind::baseline_capabilities()",
        });
      }
    }
    match = literalRe.exec(cleaned);
  }

  RUST_ACCENT_VARIANT_RE.lastIndex = 0;
  let accentMatch = RUST_ACCENT_VARIANT_RE.exec(cleaned);
  while (accentMatch !== null) {
    const line = cleaned.slice(0, accentMatch.index).split("\n").length;
    violations.push({
      rule: "single-source-rust-accent-color",
      file: relPath,
      line,
      message:
        "Hardcoded ProviderAccentColor variant outside core/provider-api single source; delegate to ProviderDriverKind::default_accent_color()",
    });
    accentMatch = RUST_ACCENT_VARIANT_RE.exec(cleaned);
  }
}

// Scans Rust adapter, runtime, and host production sources for hand-written capabilities or accent variants.
function checkRustNoHandwrittenCapabilities(
  rootDir,
  allowedLiterals,
  violations,
) {
  const matchedAllowlist = new Set();

  for (const scanRel of RUST_SCAN_ROOTS) {
    const rsFiles = walkMatchingFiles(
      path.join(rootDir, scanRel),
      (name, fullPath) =>
        name.endsWith(".rs") &&
        name !== "tests.rs" &&
        !name.endsWith("_tests.rs") &&
        /(?:^|\/)src\//.test(toPosixRel(rootDir, fullPath)),
      new Set(["target", "node_modules", "tests"]),
    );

    for (const fullPath of rsFiles) {
      const relPath = toPosixRel(rootDir, fullPath);
      const cleaned = stripRustCommentsAndStrings(
        fs.readFileSync(fullPath, "utf8"),
      );
      inspectRustSourceFile(
        cleaned,
        relPath,
        allowedLiterals,
        matchedAllowlist,
        violations,
      );
    }
  }

  for (const allowed of allowedLiterals) {
    if (!matchedAllowlist.has(allowed)) {
      violations.push({
        rule: "stale-rust-capabilities-allowlist",
        file: allowed,
        line: 1,
        message: `Allowlisted dynamic ProviderCapabilities file "${allowed}" no longer constructs ProviderCapabilities; remove stale allowlist entry`,
      });
    }
  }
}

// Runs all single-source capability and accent-color drift checks for `rootDir`.
export function runSingleSourceCapabilityChecks(
  rootDir,
  { allowedRustCapabilitiesLiterals = ALLOWED_RUST_CAPABILITIES_LITERALS } = {},
) {
  const violations = [];
  checkRustToContractsParity(rootDir, violations);
  checkUiProviderDriversImports(rootDir, violations);
  checkUiNoHandwrittenDrift(rootDir, violations);
  checkRustNoHandwrittenCapabilities(
    rootDir,
    allowedRustCapabilitiesLiterals,
    violations,
  );
  return violations;
}
