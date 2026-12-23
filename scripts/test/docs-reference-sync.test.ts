/**
 * Mechanically verifies that `docs/reference/` and `docs/architecture/` stay in sync with
 * Rust-generated `@pamu/contracts`, the frontend shortcut registry, and real workspace paths.
 * Uses standard AST parsers (`mdast`, `oxc-parser`) and `brace-expansion` without depending on
 * the legacy `typescript` JS compiler API.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import * as contracts from "@pamu/contracts";
import { APP_SHORTCUTS } from "@pamu/desktop/shortcuts";
import expand from "brace-expansion";
import { parseSync } from "oxc-parser";
import {
  collectInlineCodeSpans,
  collectTableInlineCodeSpans,
  extractH2SectionNodes,
  parseMarkdown,
} from "./markdown-ast";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Reads a repository file as UTF-8 regardless of host shell defaults.
function readRepoUtf8(...segments: string[]): string {
  return readFileSync(join(REPO_ROOT, ...segments), "utf8");
}

// Extracts top-level property names from an exported TypeScript object type alias via `oxc-parser`.
function extractExportedTypeAliasKeys(
  source: string,
  fileName: string,
  typeName: string,
): string[] {
  const parsed = parseSync(fileName, source);
  if (parsed.errors.length > 0) {
    throw new Error(
      `Failed to parse ${fileName}: ${parsed.errors[0]?.message ?? "unknown error"}`,
    );
  }
  for (const stmt of parsed.program.body) {
    if (stmt.type !== "ExportNamedDeclaration") continue;
    const decl = stmt.declaration;
    if (decl?.type !== "TSTypeAliasDeclaration" || decl.id.name !== typeName) {
      continue;
    }
    if (decl.typeAnnotation.type !== "TSTypeLiteral") {
      throw new Error(`${typeName} in ${fileName} is not an object type`);
    }
    const keys: string[] = [];
    for (const member of decl.typeAnnotation.members) {
      if (member.type !== "TSPropertySignature") continue;
      if (member.key.type === "Identifier") {
        keys.push(member.key.name);
      } else if (
        member.key.type === "Literal" &&
        typeof member.key.value === "string"
      ) {
        keys.push(member.key.value);
      }
    }
    return keys;
  }
  throw new Error(`Missing exported type alias ${typeName} in ${fileName}`);
}

// Resolves a documented relative workspace path candidate against known architecture root prefixes.
function resolveArchitecturePath(candidate: string): string | null {
  const trimmed = candidate.replace(/\/+$/, "");
  if (
    candidate.startsWith("core/") ||
    candidate.startsWith("apps/") ||
    candidate.startsWith("packages/") ||
    candidate.startsWith("scripts/") ||
    candidate.startsWith("docs/") ||
    candidate.startsWith("docker/")
  ) {
    return join(REPO_ROOT, trimmed);
  }
  if (candidate.startsWith("ui/")) {
    return join(REPO_ROOT, "apps/desktop", trimmed);
  }
  if (
    candidate.startsWith("features/") ||
    candidate.startsWith("components/")
  ) {
    return join(REPO_ROOT, "apps/desktop/ui", trimmed);
  }
  if (candidate.startsWith("runtime/") || candidate.startsWith("storage/")) {
    return join(REPO_ROOT, "core/runtime/src", trimmed);
  }
  return null;
}

// Scans tracked and untracked non-ignored production/automation files for PAMU_* env vars.
function collectWorkspacePamuEnvVars(): string[] {
  const internalVars = new Set([
    "PAMU_CLAUDE_SETTING_SOURCES",
    "PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE",
    "PAMU_CLAUDE_MCP_SERVERS_JSON",
    "PAMU_PI_WORKSPACE",
    "PAMU_PI_PERMISSION_MODE",
    "PAMU_IMPORT_ARG_SECRET",
  ]);
  const rootPrefixes = [
    "core/",
    "apps/",
    "packages/",
    "scripts/",
    ".github/workflows/",
    "xtask/",
    ".cargo/config.toml",
  ];
  const files = execFileSync(
    "git",
    ["ls-files", "-co", "--exclude-standard", "-z"],
    { cwd: REPO_ROOT, encoding: "utf8" },
  )
    .split("\0")
    .filter(Boolean);
  const found = new Set<string>();
  const addMatches = (text: string, re: RegExp) => {
    for (const match of text.matchAll(re)) {
      const name = match[1];
      if (name && !internalVars.has(name)) found.add(name);
    }
  };
  for (const raw of files) {
    const rel = raw.replaceAll("\\", "/");
    if (
      !rootPrefixes.some((prefix) => rel === prefix || rel.startsWith(prefix))
    ) {
      continue;
    }
    if (
      /(?:^|\/)(?:test|tests|fixtures)\//.test(rel) ||
      /tests\.rs$/.test(rel) ||
      /\.(?:test|spec)\./.test(rel)
    ) {
      continue;
    }
    if (
      rel !== ".cargo/config.toml" &&
      !/\.(?:rs|ts|tsx|js|sh|ps1|yml|yaml)$/.test(rel)
    ) {
      continue;
    }
    const fullPath = join(REPO_ROOT, ...rel.split("/"));
    if (!existsSync(fullPath)) continue;
    const content = readFileSync(fullPath, "utf8");
    if (rel === ".cargo/config.toml") {
      addMatches(content, /^(PAMU_[A-Z0-9_]+)\s*=/gm);
    } else if (/\.(?:rs|ts|tsx|js)$/.test(rel)) {
      addMatches(content, /"(PAMU_[A-Z0-9_]+)"/g);
      addMatches(content, /process\.env\.(PAMU_[A-Z0-9_]+)/g);
    } else {
      addMatches(content, /\$env:(PAMU_[A-Z0-9_]+)/g);
      addMatches(content, /\$\{(PAMU_[A-Z0-9_]+)/g);
      addMatches(content, /\bvars\.(PAMU_[A-Z0-9_]+)/g);
      addMatches(content, /\b(PAMU_[A-Z0-9_]+)=/g);
    }
  }
  return [...found].sort();
}

describe("docs/reference and docs/architecture single-source sync", () => {
  test("docs/reference/events-and-error-codes.md matches @pamu/contracts events and COMMAND_FAILURE_CODES exactly", () => {
    const tree = parseMarkdown(
      readRepoUtf8("docs", "reference", "events-and-error-codes.md"),
    );

    const expectedEvents = Object.entries(contracts)
      .filter(
        ([key, value]) => key.endsWith("_EVENT") && typeof value === "string",
      )
      .map(([, value]) => value as string)
      .sort();
    const eventsSection = extractH2SectionNodes(tree, "IPC 事件通道");
    const docEvents = [
      ...new Set(collectTableInlineCodeSpans(eventsSection, 0)),
    ].sort();
    expect(docEvents).toEqual(expectedEvents);

    const expectedCodes = [...contracts.COMMAND_FAILURE_CODES].sort();
    const failureSection = extractH2SectionNodes(tree, "CommandFailureCode");
    const docCodes = [
      ...new Set(collectTableInlineCodeSpans(failureSection, 1)),
    ].sort();
    expect(docCodes).toEqual(expectedCodes);
  });

  test("docs/reference/shortcuts-and-paths.md documents every APP_SHORTCUTS id", () => {
    const tree = parseMarkdown(
      readRepoUtf8("docs", "reference", "shortcuts-and-paths.md"),
    );
    const spans = new Set(collectInlineCodeSpans([tree]));
    const missing = APP_SHORTCUTS.map((spec) => spec.id).filter(
      (id) => !spans.has(id),
    );
    expect(missing).toEqual([]);
  });

  test("docs/reference/configuration-and-env.md documents every DesktopSettings field from generated bindings.ts", () => {
    const generatedBindings = readRepoUtf8(
      "packages",
      "contracts",
      "bindings.ts",
    );
    const settingsFields = extractExportedTypeAliasKeys(
      generatedBindings,
      "bindings.ts",
      "DesktopSettings",
    );
    expect(settingsFields.length).toBeGreaterThanOrEqual(15);

    const tree = parseMarkdown(
      readRepoUtf8("docs", "reference", "configuration-and-env.md"),
    );
    const settingsSection = extractH2SectionNodes(tree, "settings.json");
    const documentedFields = new Set(
      collectTableInlineCodeSpans(settingsSection, 0),
    );
    const missing = settingsFields.filter(
      (field) => !documentedFields.has(field),
    );
    expect(missing).toEqual([]);
  });

  test("docs/architecture/*.md backtick workspace paths exist with matching file or directory type", () => {
    const archDir = join(REPO_ROOT, "docs", "architecture");
    const files = readdirSync(archDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
    expect(files.length).toBeGreaterThanOrEqual(3);

    const broken: string[] = [];
    for (const file of files) {
      const tree = parseMarkdown(readRepoUtf8("docs", "architecture", file));
      for (const rawSpan of collectInlineCodeSpans([tree])) {
        if (
          !rawSpan.includes("/") ||
          rawSpan.includes(" ") ||
          rawSpan.includes("*") ||
          rawSpan.includes("<") ||
          rawSpan.includes("...") ||
          rawSpan.startsWith("http") ||
          rawSpan.startsWith("pamu://") ||
          rawSpan.startsWith("refs/") ||
          rawSpan.startsWith(".") ||
          rawSpan.startsWith("@")
        ) {
          continue;
        }
        for (const expanded of expand(rawSpan)) {
          const resolved = resolveArchitecturePath(expanded);
          if (!resolved) continue;
          const expectsDir = expanded.endsWith("/");
          if (!existsSync(resolved)) {
            broken.push(
              `${file}: missing path "${expanded}" (from "${rawSpan}")`,
            );
            continue;
          }
          const stat = statSync(resolved);
          if (expectsDir && !stat.isDirectory()) {
            broken.push(
              `${file}: expected directory for "${expanded}" but found file`,
            );
          } else if (!expectsDir && stat.isDirectory()) {
            broken.push(
              `${file}: expected file for "${expanded}" but found directory (append trailing '/')`,
            );
          }
        }
      }
    }

    expect(broken).toEqual([]);
  });

  test("packaging smoke scripts only match diagnostic stage tokens defined in core/runtime/src/diagnostics.rs", () => {
    const diagnosticsRs = readRepoUtf8(
      "core",
      "runtime",
      "src",
      "diagnostics.rs",
    );
    const stageModMatch = /pub mod stage \{([\s\S]*?)\n\}/.exec(diagnosticsRs);
    expect(stageModMatch?.[1]).toBeDefined();
    const validStages = new Set(
      [
        ...(stageModMatch?.[1] ?? "").matchAll(
          /pub const [A-Z_]+: &str = "([^"]+)";/g,
        ),
      ].map((m) => m[1]),
    );
    expect(validStages.size).toBeGreaterThanOrEqual(10);

    const smokeFiles = [
      "scripts/packaging/smoke-ubuntu-package.sh",
      "scripts/packaging/smoke-macos-package.sh",
      "scripts/packaging/smoke-windows-package.ps1",
    ];
    let checkedTokens = 0;
    const unknown: string[] = [];
    for (const relPath of smokeFiles) {
      const content = readRepoUtf8(...relPath.split("/"));
      for (const match of content.matchAll(
        /(?:\\"stage\\":\\"|"stage":")([a-z_]+)(?:\\"|")/g,
      )) {
        checkedTokens += 1;
        const token = match[1];
        if (!token || !validStages.has(token)) {
          unknown.push(`${relPath}: unknown stage "${token}"`);
        }
      }
    }
    expect(checkedTokens).toBeGreaterThanOrEqual(5);
    expect(unknown).toEqual([]);
  });

  test("docs/reference/limits-and-constants.md covers all scalar exports from @pamu/contracts constants.ts", () => {
    const tree = parseMarkdown(
      readRepoUtf8("docs", "reference", "limits-and-constants.md"),
    );
    const spans = new Set(collectInlineCodeSpans([tree]));
    const scalarExports = Object.entries(contracts)
      .filter(([key, value]) => {
        if (!/^[A-Z0-9_]+$/.test(key)) return false;
        if (typeof value !== "number" && typeof value !== "string")
          return false;
        if (
          key.endsWith("_EVENT") ||
          key.startsWith("INTERRUPTED_") ||
          key === "COMMAND_FAILURE_CODES" ||
          key.startsWith("DEFAULT_DRIVER_")
        ) {
          return false;
        }
        return true;
      })
      .map(([key]) => key)
      .sort();
    expect(scalarExports.length).toBeGreaterThanOrEqual(70);
    const missing = scalarExports.filter((key) => !spans.has(key));
    expect(missing).toEqual([]);
  });

  test("docs/reference/configuration-and-env.md documents all user/CI PAMU_* environment variables", () => {
    const tree = parseMarkdown(
      readRepoUtf8("docs", "reference", "configuration-and-env.md"),
    );
    const spans = new Set(collectInlineCodeSpans([tree]));
    const discoveredVars = collectWorkspacePamuEnvVars();
    expect(discoveredVars.length).toBeGreaterThanOrEqual(13);
    const missing = discoveredVars.filter((name) => !spans.has(name));
    expect(missing).toEqual([]);
  });
});
