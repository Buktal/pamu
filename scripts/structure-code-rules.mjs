/**
 * AST-backed mechanical code-structure checks consumed by `scripts/check-structure.mjs`:
 * 1. Hard function/method length cap (`<= 100` lines) for non-component/non-hook/non-factory TS/JS functions.
 * 2. Assembly-only guard for multi-file UI barrel files (`apps/desktop/ui/**\/index.ts(x)`).
 * 3. Ban on explicit test-only hook identifiers (`__test*`, `*TestOnly*`, `*ForTesting*`) in production trees.
 */
import ts from "typescript";

export const MAX_FN_LINES = 100;
export const MAX_UI_INDEX_FN_LINES = 30;

const REACT_COMPONENT_NAME = /^[A-Z]/;
const REACT_HOOK_NAME = /^use[A-Z]/;
const COMPOSER_FACTORY_NAME =
  /^create[A-Z].*(?:Store|Actions|Controller|Client|Adapter|Commands)$/;
const FORBIDDEN_TEST_HOOK_NAME =
  /(?:^__test|testOnly|forTesting|^__reset.*ForTest)/i;

// Returns the 1-based line number for a character offset inside a TypeScript source file.
function lineOf(sf, pos) {
  return sf.getLineAndCharacterOfPosition(pos).line + 1;
}

// Checks whether a named function is exempt from the 100-line helper cap (React component, hook, or store/adapter composer).
function isExemptOuterFunction(fileName, name) {
  if (fileName.endsWith(".tsx") && REACT_COMPONENT_NAME.test(name)) {
    return true;
  }
  if (REACT_HOOK_NAME.test(name)) {
    return true;
  }
  return COMPOSER_FACTORY_NAME.test(name);
}

// Extracts the declared identifier name and body node when `node` defines a named function or method.
function extractNamedFunction(sf, node) {
  if (ts.isFunctionDeclaration(node) && node.body) {
    return {
      name: node.name ? node.name.getText(sf) : "<default>",
      spanNode: node,
    };
  }
  if (
    (ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)) &&
    node.body &&
    node.name
  ) {
    return { name: node.name.getText(sf), spanNode: node };
  }
  if (ts.isConstructorDeclaration(node) && node.body) {
    return { name: "constructor", spanNode: node };
  }
  if (
    (ts.isPropertyAssignment(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isVariableDeclaration(node)) &&
    node.name &&
    node.initializer
  ) {
    const init = unwrapFunctionInitializer(node.initializer);
    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      return { name: node.name.getText(sf), spanNode: node };
    }
  }
  return null;
}

// Extracts an identifier name from a declaration or re-export alias when checking for forbidden test-only hooks.
function extractDeclaredName(sf, node) {
  if (ts.isExportSpecifier(node)) {
    return node.name.getText(sf);
  }
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isMethodSignature(node) ||
      ts.isPropertyDeclaration(node) ||
      ts.isPropertySignature(node) ||
      ts.isPropertyAssignment(node) ||
      ts.isClassDeclaration(node) ||
      ts.isInterfaceDeclaration(node) ||
      ts.isTypeAliasDeclaration(node) ||
      ts.isEnumDeclaration(node) ||
      ts.isParameter(node) ||
      ts.isVariableDeclaration(node)) &&
    node.name &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.getText(sf);
  }
  return null;
}

// Unwraps type assertions and parentheses around a variable initializer to inspect the inner expression.
function unwrapFunctionInitializer(node) {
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

// Verifies that multi-file UI barrel files (`index.ts`/`index.tsx`) remain thin assembly and export facades.
function checkUiIndexAssembly(relPosixFile, sf, violations) {
  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isTypeAliasDeclaration(stmt) ||
      ts.isInterfaceDeclaration(stmt)
    ) {
      continue;
    }
    const line = lineOf(sf, stmt.getStart(sf));
    if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      violations.push(
        `${relPosixFile}:${line} [assembly-only-entry] class or enum declaration is forbidden in UI index facade`,
      );
      continue;
    }
    if (ts.isFunctionDeclaration(stmt) && stmt.body) {
      const span = lineOf(sf, stmt.getEnd()) - line + 1;
      if (span > MAX_UI_INDEX_FN_LINES) {
        const name = stmt.name ? stmt.name.getText(sf) : "<anonymous>";
        violations.push(
          `${relPosixFile}:${line} [assembly-only-entry] function "${name}" has ${span} lines in UI index facade (hard cap ${MAX_UI_INDEX_FN_LINES}); move logic into sibling modules`,
        );
      }
      continue;
    }
    if (ts.isExportAssignment(stmt)) {
      const expr = unwrapFunctionInitializer(stmt.expression);
      if (expr && (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr))) {
        const span = lineOf(sf, stmt.getEnd()) - line + 1;
        if (span > MAX_UI_INDEX_FN_LINES) {
          violations.push(
            `${relPosixFile}:${line} [assembly-only-entry] function "<default>" has ${span} lines in UI index facade (hard cap ${MAX_UI_INDEX_FN_LINES}); move logic into sibling modules`,
          );
        }
      }
      continue;
    }
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        const init = unwrapFunctionInitializer(decl.initializer);
        if (
          !init ||
          (!ts.isArrowFunction(init) && !ts.isFunctionExpression(init))
        ) {
          continue;
        }
        const declLine = lineOf(sf, decl.getStart(sf));
        const span = lineOf(sf, decl.getEnd()) - declLine + 1;
        if (span > MAX_UI_INDEX_FN_LINES) {
          const name = ts.isIdentifier(decl.name)
            ? decl.name.text
            : "<anonymous>";
          violations.push(
            `${relPosixFile}:${declLine} [assembly-only-entry] function "${name}" has ${span} lines in UI index facade (hard cap ${MAX_UI_INDEX_FN_LINES}); move logic into sibling modules`,
          );
        }
      }
    }
  }
}

// Runs AST-based function-length, UI barrel assembly, and test-hook checks on one production TS/JS file.
export function inspectTsCodeRules(
  relPosixFile,
  fileName,
  content,
  hasSiblingProdFiles,
) {
  const violations = [];
  const sf = ts.createSourceFile(
    relPosixFile,
    content,
    ts.ScriptTarget.Latest,
    true,
  );

  const isUiIndex =
    relPosixFile.startsWith("apps/desktop/ui/") &&
    (fileName === "index.ts" || fileName === "index.tsx");
  if (isUiIndex && hasSiblingProdFiles) {
    checkUiIndexAssembly(relPosixFile, sf, violations);
  }

  // Walks every AST node to enforce function line caps and ban test-only hook names.
  function visit(node) {
    const namedFn = extractNamedFunction(sf, node);
    if (namedFn && !isExemptOuterFunction(fileName, namedFn.name)) {
      const startLine = lineOf(sf, namedFn.spanNode.getStart(sf));
      const endLine = lineOf(sf, namedFn.spanNode.getEnd());
      const lineCount = endLine - startLine + 1;
      if (lineCount > MAX_FN_LINES) {
        violations.push(
          `${relPosixFile}:${startLine} [max-fn-lines] function "${namedFn.name}" has ${lineCount} lines (hard cap ${MAX_FN_LINES})`,
        );
      }
    }

    const declaredName = extractDeclaredName(sf, node);
    if (declaredName && FORBIDDEN_TEST_HOOK_NAME.test(declaredName)) {
      const line = lineOf(sf, node.getStart(sf));
      violations.push(
        `${relPosixFile}:${line} [no-test-hook] test-only identifier "${declaredName}" is forbidden in production source`,
      );
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}
