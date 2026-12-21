/**
 * Mechanically verifies that `docs/reference/` and `docs/architecture/` stay in sync with
 * Rust-generated `@pamu/contracts`, the frontend shortcut registry, and real workspace paths.
 * Uses standard AST parsers (`mdast`, `oxc-parser`) and `brace-expansion` without depending on
 * the legacy `typescript` JS compiler API.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import * as contracts from "@pamu/contracts";
import expand from "brace-expansion";
import type { Content, Heading, InlineCode, Root, Table } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { parseSync } from "oxc-parser";
import { visit } from "unist-util-visit";
import { APP_SHORTCUTS } from "../../apps/desktop/ui/lib/shortcuts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Reads a repository file as UTF-8 regardless of host shell defaults.
function readRepoUtf8(...segments: string[]): string {
  return readFileSync(join(REPO_ROOT, ...segments), "utf8");
}

// Parses a GitHub Flavored Markdown document into an mdast syntax tree.
function parseMarkdown(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
}

// Extracts concatenated plain text from any mdast subtree (headings, cells, etc.).
function extractNodeText(node: Content | Root): string {
  const parts: string[] = [];
  visit(node, (child) => {
    if (
      (child.type === "text" || child.type === "inlineCode") &&
      typeof child.value === "string"
    ) {
      parts.push(child.value);
    }
  });
  return parts.join("");
}

// Collects all inline code spans from an mdast node or slice of top-level nodes.
function collectInlineCodeSpans(nodes: readonly (Content | Root)[]): string[] {
  const spans: string[] = [];
  for (const node of nodes) {
    visit(node, "inlineCode", (code: InlineCode) => {
      spans.push(code.value.trim());
    });
  }
  return spans;
}

// Returns the top-level mdast nodes belonging to the first level-2 section whose heading contains `headingFragment`.
function extractH2SectionNodes(tree: Root, headingFragment: string): Content[] {
  const startIdx = tree.children.findIndex(
    (node): node is Heading =>
      node.type === "heading" &&
      node.depth === 2 &&
      extractNodeText(node).includes(headingFragment),
  );
  if (startIdx === -1) {
    throw new Error(`Missing level-2 heading matching "${headingFragment}"`);
  }
  const section: Content[] = [];
  for (let i = startIdx + 1; i < tree.children.length; i += 1) {
    const child = tree.children[i];
    if (child.type === "heading" && child.depth <= 2) {
      break;
    }
    section.push(child);
  }
  return section;
}

// Collects inline code spans from data rows of tables in `nodes` (optionally restricted to one column index).
function collectTableInlineCodeSpans(
  nodes: readonly Content[],
  columnIndex?: number,
): string[] {
  const spans: string[] = [];
  for (const node of nodes) {
    if (node.type !== "table") continue;
    const table = node as Table;
    for (const row of table.children.slice(1)) {
      const cells =
        columnIndex === undefined
          ? row.children
          : row.children.slice(columnIndex, columnIndex + 1);
      for (const cell of cells) {
        spans.push(...collectInlineCodeSpans([cell]));
      }
    }
  }
  return spans;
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

  test("docs/reference/configuration-and-env.md documents every DesktopSettings field from generated host.ts", () => {
    const hostContracts = readRepoUtf8("packages", "contracts", "host.ts");
    const settingsFields = extractExportedTypeAliasKeys(
      hostContracts,
      "host.ts",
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
});
