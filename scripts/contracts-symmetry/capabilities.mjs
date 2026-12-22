/**
 * Verifies single-source integrity for provider capability baselines and default driver accent colors
 * across desktop UI production code (`apps/desktop/ui/`). Rust capability literal integrity is enforced
 * at compile time via `#[non_exhaustive]` on `ProviderCapabilities`, and hardcoded Rust
 * `ProviderAccentColor::<Variant>` references are enforced via `ast-grep`.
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
  toPosixRel,
  walkMatchingFiles,
} from "./rust.mjs";

export const UI_PROVIDER_DRIVERS_REL = "apps/desktop/ui/lib/providerDrivers.ts";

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

// Extracts the static string key from a TypeScript object literal property name node.
function getPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteralLike(nameNode)) {
    return nameNode.text;
  }
  return null;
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

// Runs UI single-source capability and accent-color drift checks for `rootDir`.
export function runSingleSourceCapabilityChecks(rootDir) {
  const violations = [];
  checkUiProviderDriversImports(rootDir, violations);
  checkUiNoHandwrittenDrift(rootDir, violations);
  return violations;
}
