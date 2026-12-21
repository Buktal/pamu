/**
 * TypeScript AST scanners and rule checkers verifying bidirectional symmetry between
 * host-registered Tauri IPC commands, frontend `ui/agent/` bridge wrappers, production UI
 * consumers, and frontend test suites.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

import { toPosixRel, walkMatchingFiles } from "./rust.mjs";

export const RUST_LIB_REL = "apps/desktop/src-tauri/src/lib.rs";
export const AGENT_BRIDGE_DIR_REL = "apps/desktop/ui/agent";
export const UI_ROOT_REL = "apps/desktop/ui";
export const DESKTOP_TEST_ROOT_REL = "apps/desktop/test";

const SKIP_DIRS = new Set(["node_modules", "dist", "target"]);
const TEST_FILE_RE = /\.(?:test|spec)\.(?:ts|tsx)$/;
const TEST_TITLE_CALLEES = new Set(["describe", "test", "it"]);

// Returns whether a TypeScript declaration carries the `export` modifier.
function hasExportModifier(node) {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts
        .getModifiers(node)
        ?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword),
  );
}

// Collects `invokeCommand(...)` calls and referenced identifier names inside a single AST subtree.
function collectCallsInSubtree(
  rootNode,
  sf,
  relPath,
  isBridgeFile,
  violations,
) {
  const invokedCommands = [];
  const referencedIds = new Set();

  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "invokeCommand"
    ) {
      const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
      const firstArg = node.arguments[0];
      if (firstArg && ts.isStringLiteralLike(firstArg)) {
        invokedCommands.push({ command: firstArg.text, file: relPath, line });
      } else if (!isBridgeFile) {
        violations.push({
          rule: "ipc-static-command-name",
          file: relPath,
          line,
          message:
            "invokeCommand() must pass a static string literal command name so CI can verify Rust/TS IPC symmetry",
        });
      }
    } else if (ts.isIdentifier(node)) {
      referencedIds.add(node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(rootNode);
  return { invokedCommands, referencedIds };
}

// Records one top-level variable or function symbol and its direct IPC calls into `symbols`.
function recordTopLevelSymbol(
  name,
  bodyNode,
  declNode,
  exported,
  ctx,
  symbols,
  fileLevelCommands,
) {
  const line =
    ctx.sf.getLineAndCharacterOfPosition(declNode.getStart(ctx.sf)).line + 1;
  const { invokedCommands, referencedIds } = collectCallsInSubtree(
    bodyNode,
    ctx.sf,
    ctx.relPath,
    ctx.isBridgeFile,
    ctx.violations,
  );
  referencedIds.delete(name);
  symbols.set(name, {
    exported,
    line,
    directCommands: invokedCommands,
    localRefs: referencedIds,
  });
  fileLevelCommands.push(...invokedCommands);
}

// Collects top-level declarations, direct invokeCommand calls, and named re-exports from a bridge AST.
function collectBridgeFileSymbols(sf, relPath, isBridgeFile, violations) {
  const symbols = new Map();
  const reExportAliases = [];
  const fileLevelCommands = [];
  const ctx = { sf, relPath, isBridgeFile, violations };

  for (const stmt of sf.statements) {
    if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        recordTopLevelSymbol(
          decl.name.text,
          decl.initializer,
          decl,
          exported,
          ctx,
          symbols,
          fileLevelCommands,
        );
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name && stmt.body) {
      recordTopLevelSymbol(
        stmt.name.text,
        stmt.body,
        stmt,
        hasExportModifier(stmt),
        ctx,
        symbols,
        fileLevelCommands,
      );
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      recordTopLevelSymbol(
        stmt.name.text,
        stmt,
        stmt,
        hasExportModifier(stmt),
        ctx,
        symbols,
        fileLevelCommands,
      );
    } else if (ts.isExportAssignment(stmt)) {
      recordTopLevelSymbol(
        "default",
        stmt.expression,
        stmt,
        true,
        ctx,
        symbols,
        fileLevelCommands,
      );
    } else if (ts.isExpressionStatement(stmt)) {
      const { invokedCommands } = collectCallsInSubtree(
        stmt,
        ctx.sf,
        ctx.relPath,
        ctx.isBridgeFile,
        ctx.violations,
      );
      fileLevelCommands.push(...invokedCommands);
    } else if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const spec of stmt.exportClause.elements) {
        if (spec.isTypeOnly) continue;
        reExportAliases.push({
          localName: (spec.propertyName ?? spec.name).text,
          exportName: spec.name.text,
        });
      }
    }
  }

  for (const { localName, exportName } of reExportAliases) {
    const existing = symbols.get(localName);
    if (!existing) continue;
    if (localName === exportName) {
      existing.exported = true;
    } else {
      symbols.set(exportName, {
        exported: true,
        line: existing.line,
        directCommands: [],
        localRefs: new Set([localName]),
      });
    }
  }

  return { symbols, fileLevelCommands };
}

// Resolves transitive reachability from exported symbols to invoked Rust IPC command names.
function resolveExportedBridgeCommands(symbols, relPath) {
  const exportsByName = new Map();
  const reachableCommands = new Set();

  for (const [name, info] of symbols.entries()) {
    if (!info.exported) continue;
    const visited = new Set([name]);
    const queue = [name];
    const commands = new Set();

    while (queue.length > 0) {
      const curInfo = symbols.get(queue.shift());
      if (!curInfo) continue;
      for (const call of curInfo.directCommands) {
        commands.add(call.command);
        reachableCommands.add(call.command);
      }
      for (const ref of curInfo.localRefs) {
        if (symbols.has(ref) && !visited.has(ref)) {
          visited.add(ref);
          queue.push(ref);
        }
      }
    }

    if (commands.size > 0) {
      exportsByName.set(name, {
        file: relPath,
        line: info.line,
        commands: [...commands].sort(),
      });
    }
  }

  return { exportsByName, reachableCommands };
}

// Extracts all invoked IPC commands and command-backing exported wrappers under `apps/desktop/ui/agent/*.ts`.
export function extractBridgeExportsAndCommands(rootDir, violations) {
  const bridgeDir = path.join(rootDir, AGENT_BRIDGE_DIR_REL);
  const exportsByName = new Map();
  const invokedLocations = new Map();
  const unexportedInvocations = [];

  if (!fs.existsSync(bridgeDir)) {
    violations.push({
      rule: "ipc-bridge-dir-missing",
      file: AGENT_BRIDGE_DIR_REL,
      line: 1,
      message: "Frontend agent bridge directory is missing",
    });
    return { exportsByName, invokedLocations, unexportedInvocations };
  }

  const entries = fs
    .readdirSync(bridgeDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const fullPath = path.join(bridgeDir, entry.name);
    const relPath = toPosixRel(rootDir, fullPath);
    const sf = ts.createSourceFile(
      fullPath,
      fs.readFileSync(fullPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    if (entry.name !== "bridge.ts") {
      checkDirectTauriCoreReferences(sf, relPath, violations);
    }
    const { symbols, fileLevelCommands } = collectBridgeFileSymbols(
      sf,
      relPath,
      entry.name === "bridge.ts",
      violations,
    );
    const { exportsByName: fileExports, reachableCommands } =
      resolveExportedBridgeCommands(symbols, relPath);

    for (const [exportName, meta] of fileExports.entries()) {
      const existing = exportsByName.get(exportName);
      if (existing) {
        violations.push({
          rule: "ipc-duplicate-bridge-export",
          file: meta.file,
          line: meta.line,
          message: `Duplicate bridge export "${exportName}" already defined in ${existing.file}:${existing.line}`,
        });
      }
      exportsByName.set(exportName, meta);
    }
    for (const call of fileLevelCommands) {
      if (!invokedLocations.has(call.command)) {
        invokedLocations.set(call.command, []);
      }
      invokedLocations
        .get(call.command)
        .push({ file: call.file, line: call.line });
      if (!reachableCommands.has(call.command)) {
        unexportedInvocations.push(call);
      }
    }
  }

  return { exportsByName, invokedLocations, unexportedInvocations };
}

// Returns whether a module specifier imported from `importerFullPath` targets `apps/desktop/ui/agent/*.ts`.
function isAgentBridgeSpecifier(specifier, importerFullPath, rootDir) {
  if (specifier.startsWith("@/agent/")) {
    return !specifier.slice("@/agent/".length).includes("/");
  }
  if (specifier.startsWith(".")) {
    const resolved = path.resolve(path.dirname(importerFullPath), specifier);
    const rel = toPosixRel(rootDir, resolved).replace(/\.ts$/, "");
    if (!rel.startsWith(`${AGENT_BRIDGE_DIR_REL}/`)) return false;
    return !rel.slice(`${AGENT_BRIDGE_DIR_REL}/`.length).includes("/");
  }
  return false;
}

// Flags static or dynamic `@tauri-apps/api/core` imports/re-exports outside `ui/agent/bridge.ts`.
function checkDirectTauriCoreReferences(sf, relPath, violations) {
  const pushViolation = (node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    violations.push({
      rule: "ipc-stray-invocation",
      file: relPath,
      line,
      message:
        'Direct "@tauri-apps/api/core" import outside ui/agent/bridge.ts bypasses the typed IPC facade',
    });
  };
  const visit = (node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      node.moduleSpecifier.text === "@tauri-apps/api/core"
    ) {
      pushViolation(node);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      node.arguments[0].text === "@tauri-apps/api/core"
    ) {
      pushViolation(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
}

// Collects non-type agent bridge imports and stray Tauri core imports from a single TypeScript file.
function collectAgentImports(sf, fullPath, rootDir, relPath, violations) {
  const localToOriginal = new Map();
  const namespaceIds = new Set();
  const importNodes = new Set();

  if (violations) {
    checkDirectTauriCoreReferences(sf, relPath, violations);
  }

  for (const stmt of sf.statements) {
    if (
      !ts.isImportDeclaration(stmt) ||
      !ts.isStringLiteralLike(stmt.moduleSpecifier)
    ) {
      continue;
    }
    const spec = stmt.moduleSpecifier.text;
    if (
      stmt.importClause?.isTypeOnly ||
      !isAgentBridgeSpecifier(spec, fullPath, rootDir)
    ) {
      continue;
    }
    importNodes.add(stmt);
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (el.isTypeOnly) continue;
        localToOriginal.set(el.name.text, (el.propertyName ?? el.name).text);
      }
    } else if (ts.isNamespaceImport(bindings)) {
      namespaceIds.add(bindings.name.text);
    }
  }

  return { localToOriginal, namespaceIds, importNodes };
}

// Collects agent bridge exports consumed in production UI and flags stray `invokeCommand` calls.
function collectUiConsumedAgentExports(rootDir, violations) {
  const uiFiles = walkMatchingFiles(
    path.join(rootDir, UI_ROOT_REL),
    (name) => name.endsWith(".ts") || name.endsWith(".tsx"),
    SKIP_DIRS,
  );
  const agentRootPosix = `${AGENT_BRIDGE_DIR_REL}/`;
  const consumed = new Set();

  for (const fullPath of uiFiles) {
    const relPath = toPosixRel(rootDir, fullPath);
    if (
      relPath.startsWith(agentRootPosix) &&
      !relPath.slice(agentRootPosix.length).includes("/")
    ) {
      continue;
    }

    const sf = ts.createSourceFile(
      fullPath,
      fs.readFileSync(fullPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const { localToOriginal, namespaceIds, importNodes } = collectAgentImports(
      sf,
      fullPath,
      rootDir,
      relPath,
      violations,
    );

    const visit = (node) => {
      if (
        importNodes.has(node) ||
        ts.isExportDeclaration(node) ||
        ts.isTypeNode(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node)
      ) {
        return;
      }
      if (ts.isCallExpression(node)) {
        const isStrayDirect =
          ts.isIdentifier(node.expression) &&
          (node.expression.text === "invokeCommand" ||
            localToOriginal.get(node.expression.text) === "invokeCommand");
        const isStrayNamespace =
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          namespaceIds.has(node.expression.expression.text) &&
          node.expression.name.text === "invokeCommand";
        if (isStrayDirect || isStrayNamespace) {
          const line =
            sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
          violations.push({
            rule: "ipc-stray-invocation",
            file: relPath,
            line,
            message:
              "invokeCommand() must only be called inside top-level apps/desktop/ui/agent/*.ts bridge modules",
          });
        }
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaceIds.has(node.expression.text)
      ) {
        consumed.add(node.name.text);
      } else if (ts.isIdentifier(node)) {
        const parent = node.parent;
        const isPropertyKey =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node);
        if (!isPropertyKey) {
          const original = localToOriginal.get(node.text);
          if (original) consumed.add(original);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return consumed;
}

// Returns whether `node` is the title string literal argument of a `describe`/`test`/`it` call.
function isTestTitleStringLiteral(node) {
  const parent = node.parent;
  if (!parent || !ts.isCallExpression(parent) || parent.arguments[0] !== node) {
    return false;
  }
  const callee = parent.expression;
  if (ts.isIdentifier(callee)) return TEST_TITLE_CALLEES.has(callee.text);
  if (
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression)
  ) {
    return TEST_TITLE_CALLEES.has(callee.expression.text);
  }
  return false;
}

// Collects IPC command literals and bridge wrapper references exercised by real `*.test.*`/`*.spec.*` files.
function collectDesktopTestCoverage(rootDir, knownCommands, knownExports) {
  const testFiles = walkMatchingFiles(
    path.join(rootDir, DESKTOP_TEST_ROOT_REL),
    (name) => TEST_FILE_RE.test(name),
    new Set([...SKIP_DIRS, "support"]),
  );
  const testedCommands = new Set();
  const testedExports = new Set();

  for (const fullPath of testFiles) {
    const sf = ts.createSourceFile(
      fullPath,
      fs.readFileSync(fullPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      fullPath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const { localToOriginal, namespaceIds, importNodes } = collectAgentImports(
      sf,
      fullPath,
      rootDir,
      toPosixRel(rootDir, fullPath),
      null,
    );

    const visit = (node) => {
      if (
        importNodes.has(node) ||
        ts.isTypeNode(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isInterfaceDeclaration(node)
      ) {
        return;
      }
      if (ts.isStringLiteralLike(node) && !isTestTitleStringLiteral(node)) {
        if (knownCommands.has(node.text)) testedCommands.add(node.text);
        if (knownExports.has(node.text)) testedExports.add(node.text);
      } else if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        namespaceIds.has(node.expression.text) &&
        knownExports.has(node.name.text)
      ) {
        testedExports.add(node.name.text);
      } else if (
        (ts.isPropertyAssignment(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isShorthandPropertyAssignment(node)) &&
        ts.isIdentifier(node.name) &&
        knownExports.has(node.name.text)
      ) {
        testedExports.add(node.name.text);
      } else if (ts.isIdentifier(node)) {
        const original = localToOriginal.get(node.text);
        if (original && knownExports.has(original)) {
          testedExports.add(original);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  return { testedCommands, testedExports };
}

// Appends stale-allowlist violations for any entry in `allowlist` not matched during the scan.
function reportStaleAllowlistEntries(
  allowlist,
  used,
  file,
  constantName,
  violations,
) {
  for (const allowed of allowlist) {
    if (!used.has(allowed)) {
      violations.push({
        rule: "stale-ipc-allowlist",
        file,
        line: 1,
        message: `Allowlisted entry "${allowed}" is stale; remove it from ${constantName}`,
      });
    }
  }
}

// Checks Rule 1 (Rust <-> TS IPC command symmetry) and allowlist freshness.
export function checkRustTsCommandSymmetry(
  rustCommands,
  invokedLocations,
  unexportedInvocations,
  allowlists,
  violations,
) {
  const usedHostOnly = new Set();
  const usedUnexported = new Set();

  for (const call of unexportedInvocations) {
    if (allowlists.infraUnexportedCommands.has(call.command)) {
      usedUnexported.add(call.command);
    } else {
      violations.push({
        rule: "ipc-unexported-wrapper",
        file: call.file,
        line: call.line,
        message: `Command "${call.command}" is invoked inside an unexported helper not reachable from any bridge export`,
      });
    }
  }

  for (const cmd of [...rustCommands].sort()) {
    if (!invokedLocations.has(cmd)) {
      if (allowlists.hostOnlyCommands.has(cmd)) {
        usedHostOnly.add(cmd);
      } else {
        violations.push({
          rule: "ipc-missing-frontend-wrapper",
          file: RUST_LIB_REL,
          line: 1,
          message: `Rust IPC command "${cmd}" is registered in generate_handler![] but never invoked in ${AGENT_BRIDGE_DIR_REL}/`,
        });
      }
    }
  }

  for (const [cmd, locs] of [...invokedLocations.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    if (!rustCommands.has(cmd)) {
      violations.push({
        rule: "ipc-unregistered-command",
        file: locs[0].file,
        line: locs[0].line,
        message: `Frontend invokes "${cmd}" which is not registered in ${RUST_LIB_REL} generate_handler![]`,
      });
    }
  }

  reportStaleAllowlistEntries(
    allowlists.hostOnlyCommands,
    usedHostOnly,
    RUST_LIB_REL,
    "ALLOWED_HOST_ONLY_COMMANDS",
    violations,
  );
  reportStaleAllowlistEntries(
    allowlists.infraUnexportedCommands,
    usedUnexported,
    AGENT_BRIDGE_DIR_REL,
    "ALLOWED_INFRA_UNEXPORTED_COMMANDS",
    violations,
  );
}

// Checks Rule 2 (production UI consumption & frontend test coverage for every command-backing export).
export function checkUiAndTestConsumption(
  rootDir,
  rustCommands,
  exportsByName,
  allowlists,
  violations,
) {
  const uiConsumed = collectUiConsumedAgentExports(rootDir, violations);
  const usedInfraOnly = new Set();
  const commandToExports = new Map();

  for (const [exportName, meta] of [...exportsByName.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    for (const cmd of meta.commands) {
      if (!commandToExports.has(cmd)) commandToExports.set(cmd, []);
      commandToExports.get(cmd).push(exportName);
    }
    if (!uiConsumed.has(exportName)) {
      if (allowlists.infraOnlyExports.has(exportName)) {
        usedInfraOnly.add(exportName);
      } else {
        violations.push({
          rule: "ipc-unused-frontend-export",
          file: meta.file,
          line: meta.line,
          message: `Bridge export "${exportName}" (${meta.commands.join(", ")}) is not consumed by any production UI module`,
        });
      }
    }
  }

  const { testedCommands, testedExports } = collectDesktopTestCoverage(
    rootDir,
    rustCommands,
    new Set(exportsByName.keys()),
  );
  const usedUntested = new Set();

  for (const cmd of [...rustCommands].sort()) {
    if (allowlists.hostOnlyCommands.has(cmd)) continue;
    const wrappers = commandToExports.get(cmd) ?? [];
    if (
      !testedCommands.has(cmd) &&
      !wrappers.some((w) => testedExports.has(w))
    ) {
      if (allowlists.untestedCommands.has(cmd)) {
        usedUntested.add(cmd);
      } else {
        violations.push({
          rule: "ipc-untested-command",
          file: RUST_LIB_REL,
          line: 1,
          message: `IPC command "${cmd}" (wrappers: ${wrappers.join(", ") || "none"}) has zero frontend test coverage under ${DESKTOP_TEST_ROOT_REL}/`,
        });
      }
    }
  }

  reportStaleAllowlistEntries(
    allowlists.infraOnlyExports,
    usedInfraOnly,
    AGENT_BRIDGE_DIR_REL,
    "ALLOWED_INFRA_ONLY_EXPORTS",
    violations,
  );
  reportStaleAllowlistEntries(
    allowlists.untestedCommands,
    usedUntested,
    DESKTOP_TEST_ROOT_REL,
    "ALLOWED_UNTESTED_COMMANDS",
    violations,
  );
}
