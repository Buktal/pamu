/**
 * Documentation tree and single-source reference synchronization tests.
 * Uses GFM `mdast` and Rust-generated `@pamu/contracts` exports (including
 * `DESKTOP_SETTINGS_KEYS` and `COMMAND_FAILURE_CODES`). Standard Markdown link
 * target existence is enforced by `remark-validate-links` (`mise run docs-links`).
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import * as contracts from "@pamu/contracts";
import { APP_SHORTCUTS } from "@pamu/desktop/shortcuts";
import type {
  Content,
  Definition,
  Heading,
  Html,
  Image,
  InlineCode,
  Link,
  ListItem,
  Root,
  Table,
} from "mdast";
import { remark } from "remark";
import remarkGfm from "remark-gfm";
import { visit } from "unist-util-visit";
import { REPO_ROOT, readRepoUtf8 } from "./support";

const markdownParser = remark().use(remarkGfm);

// Parses a GitHub Flavored Markdown document into an mdast syntax tree.
function parseMarkdown(markdown: string): Root {
  return markdownParser.parse(markdown);
}

// Extracts concatenated plain text from any mdast subtree.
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

// Returns top-level mdast nodes for the first level-2 section matching `headingFragment`.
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
    if (child.type === "heading" && child.depth <= 2) break;
    section.push(child);
  }
  return section;
}

// Collects inline code spans from table data rows (optionally restricted to one column).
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

// Normalizes a raw link target to its local relative path, returning null for URLs or bare anchors.
function normalizeRelativeTarget(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return null;
  }
  return trimmed.split("#")[0] || null;
}

// Extracts normalized local relative href targets from raw HTML markup (ignored by remark-validate-links).
function extractHtmlHrefs(html: string): string[] {
  const targets: string[] = [];
  for (const match of html.matchAll(/href\s*=\s*["']([^"']+)["']/g)) {
    const target = normalizeRelativeTarget(match[1]);
    if (target) targets.push(target);
  }
  return targets;
}

// Extracts local relative link targets from mdast link/image/definition nodes (and optional HTML href).
function extractRelativeLinksFromNodes(
  nodes: readonly (Content | Root)[],
  includeHtmlHref = false,
): string[] {
  const targets: string[] = [];
  for (const node of nodes) {
    visit(node, (child) => {
      if (
        child.type === "link" ||
        child.type === "image" ||
        child.type === "definition"
      ) {
        const target = normalizeRelativeTarget(
          (child as Link | Image | Definition).url,
        );
        if (target) targets.push(target);
      } else if (includeHtmlHref && child.type === "html") {
        targets.push(...extractHtmlHrefs((child as Html).value));
      }
    });
  }
  return targets;
}

// Extracts local relative targets from all raw HTML nodes in a document tree.
function extractHtmlRelativeHrefs(tree: Root): string[] {
  const targets: string[] = [];
  visit(tree, "html", (node: Html) => {
    targets.push(...extractHtmlHrefs(node.value));
  });
  return targets;
}

// Collects local relative link targets from bullet list items within `nodes`.
function extractListItemRelativeLinks(
  nodes: readonly (Content | Root)[],
): string[] {
  const listItems: ListItem[] = [];
  for (const node of nodes) {
    visit(node, "listItem", (item: ListItem) => {
      listItems.push(item);
    });
  }
  return extractRelativeLinksFromNodes(listItems);
}

// Recursively collects POSIX-normalized relative paths of all `.md` files under `dir`.
function collectMarkdownFiles(rootDir: string, dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectMarkdownFiles(rootDir, fullPath));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(relative(rootDir, fullPath).split("\\").join("/"));
    }
  }
  return results.sort();
}

// Extracts direct child doc paths listed in bullet items of an index document (or H2 section).
function extractIndexBulletTargets(
  docsRoot: string,
  indexRelPath: string,
  markdown: string,
  h2HeadingFragment?: string,
): string[] {
  const indexDir = dirname(join(docsRoot, indexRelPath));
  const tree = parseMarkdown(markdown);
  const nodes = h2HeadingFragment
    ? extractH2SectionNodes(tree, h2HeadingFragment)
    : [tree];
  const targets = extractListItemRelativeLinks(nodes)
    .map((target) =>
      relative(docsRoot, resolve(indexDir, target)).split("\\").join("/"),
    )
    .filter((rel) => rel.endsWith(".md") && !rel.startsWith(".."));
  return [...new Set(targets)];
}

// Resolves a documented relative workspace path candidate against known architecture root prefixes.
function resolveArchitecturePath(candidate: string): string | null {
  const trimmed = candidate.replace(/\/+$/, "");
  if (/^(?:core|apps|packages|scripts|docs|docker)\//.test(candidate)) {
    return join(REPO_ROOT, trimmed);
  }
  if (candidate.startsWith("ui/")) {
    return join(REPO_ROOT, "apps/desktop", trimmed);
  }
  if (/^(?:features|components)\//.test(candidate)) {
    return join(REPO_ROOT, "apps/desktop/ui", trimmed);
  }
  if (/^(?:runtime|storage)\//.test(candidate)) {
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
      if (match[1] && !internalVars.has(match[1])) found.add(match[1]);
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

describe("Documentation tree and single-source reference sync", () => {
  test("README.md and README.zh-CN.md keep valid bilingual links and entry points", () => {
    const readme = readRepoUtf8("README.md");
    const zhReadme = readRepoUtf8("README.zh-CN.md");
    expect(readme).toContain("README.zh-CN.md");
    expect(zhReadme).toContain("README.md");

    for (const content of [readme, zhReadme]) {
      expect(content).toContain("./docs/README.md");
      expect(content).toContain("LICENSE");
      const tree = parseMarkdown(content);
      for (const target of extractHtmlRelativeHrefs(tree)) {
        expect(existsSync(resolve(REPO_ROOT, target))).toBe(true);
      }
      for (const target of extractRelativeLinksFromNodes([tree], true)) {
        const rel = relative(REPO_ROOT, resolve(REPO_ROOT, target))
          .split("\\")
          .join("/");
        if (rel.endsWith(".md")) {
          expect(["README.md", "README.zh-CN.md", "docs/README.md"]).toContain(
            rel,
          );
        }
      }
    }
  });

  test("docs/ maintains a reachable unique-parent tree index with zero cross-references and synced ADR range", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const allDocs = collectMarkdownFiles(docsRoot, docsRoot);

    const indexChildren = new Map<string, string[]>([
      [
        "README.md",
        extractIndexBulletTargets(
          docsRoot,
          "README.md",
          readFileSync(join(docsRoot, "README.md"), "utf8"),
        ),
      ],
      [
        "architecture/overview.md",
        extractIndexBulletTargets(
          docsRoot,
          "architecture/overview.md",
          readFileSync(join(docsRoot, "architecture", "overview.md"), "utf8"),
          "模块文档",
        ),
      ],
      [
        "adr/README.md",
        extractIndexBulletTargets(
          docsRoot,
          "adr/README.md",
          readFileSync(join(docsRoot, "adr", "README.md"), "utf8"),
        ),
      ],
      [
        "reference/README.md",
        extractIndexBulletTargets(
          docsRoot,
          "reference/README.md",
          readFileSync(join(docsRoot, "reference", "README.md"), "utf8"),
        ),
      ],
    ]);

    const parents = new Map<string, string[]>();
    const visited = new Set<string>(["README.md"]);
    const queue = ["README.md"];
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) continue;
      for (const child of indexChildren.get(current) ?? []) {
        const list = parents.get(child) ?? [];
        list.push(current);
        parents.set(child, list);
        if (!visited.has(child)) {
          visited.add(child);
          queue.push(child);
        }
      }
    }

    expect(allDocs.filter((doc) => !visited.has(doc))).toEqual([]);
    for (const doc of allDocs) {
      if (doc !== "README.md") expect(parents.get(doc)).toHaveLength(1);
      const docPath = join(docsRoot, doc);
      const allowedTargets = new Set(indexChildren.get(doc) ?? []);
      const tree = parseMarkdown(readFileSync(docPath, "utf8"));
      for (const target of extractHtmlRelativeHrefs(tree)) {
        expect(existsSync(resolve(dirname(docPath), target))).toBe(true);
      }
      for (const target of extractRelativeLinksFromNodes([tree], true)) {
        const relToDocs = relative(docsRoot, resolve(dirname(docPath), target))
          .split("\\")
          .join("/");
        if (relToDocs.endsWith(".md")) {
          expect(relToDocs.startsWith("..")).toBe(false);
          expect(allowedTargets.has(relToDocs)).toBe(true);
        }
      }
    }

    const glossaryMdTargets = extractRelativeLinksFromNodes(
      [parseMarkdown(readRepoUtf8("GLOSSARY.md"))],
      true,
    ).filter((target) => target.endsWith(".md"));
    expect(glossaryMdTargets).toEqual([]);

    const adrNumbers = readdirSync(join(docsRoot, "adr"))
      .map((name) => /^(\d{4})-.*\.md$/.exec(name)?.[1])
      .filter((num): num is string => Boolean(num))
      .sort();
    const expectedAdrRange = `ADR ${adrNumbers[0]}–${adrNumbers[adrNumbers.length - 1]}`;
    expect(readRepoUtf8("docs", "README.md")).toContain(expectedAdrRange);
    expect(readRepoUtf8("docs", "architecture", "agent-runtime.md")).toContain(
      expectedAdrRange,
    );
  });

  test("docs/reference/ stays synchronized with @pamu/contracts, APP_SHORTCUTS, DesktopSettings, and PAMU_* env vars", () => {
    const eventsTree = parseMarkdown(
      readRepoUtf8("docs", "reference", "ipc-protocol.md"),
    );
    const expectedEvents = Object.entries(contracts)
      .filter(
        ([key, value]) => key.endsWith("_EVENT") && typeof value === "string",
      )
      .map(([, value]) => value as string)
      .sort();
    expect(
      [
        ...new Set(
          collectTableInlineCodeSpans(
            extractH2SectionNodes(eventsTree, "IPC 事件通道"),
            0,
          ),
        ),
      ].sort(),
    ).toEqual(expectedEvents);
    expect(
      [
        ...new Set(
          collectTableInlineCodeSpans(
            extractH2SectionNodes(eventsTree, "CommandFailureCode"),
            1,
          ),
        ),
      ].sort(),
    ).toEqual([...contracts.COMMAND_FAILURE_CODES].sort());

    const shortcutsSpans = new Set(
      collectInlineCodeSpans([
        parseMarkdown(readRepoUtf8("docs", "reference", "shortcuts.md")),
      ]),
    );
    expect(
      APP_SHORTCUTS.map((spec) => spec.id).filter(
        (id) => !shortcutsSpans.has(id),
      ),
    ).toEqual([]);

    const configTree = parseMarkdown(
      readRepoUtf8("docs", "reference", "configuration.md"),
    );
    const documentedSettings = new Set(
      collectTableInlineCodeSpans(
        extractH2SectionNodes(configTree, "settings.json"),
        0,
      ),
    );
    expect(
      contracts.DESKTOP_SETTINGS_KEYS.filter(
        (field) => !documentedSettings.has(field),
      ),
    ).toEqual([]);

    const envTree = parseMarkdown(
      readRepoUtf8("docs", "reference", "environment-variables.md"),
    );
    const envSpans = new Set(collectInlineCodeSpans([envTree]));
    expect(
      collectWorkspacePamuEnvVars().filter((name) => !envSpans.has(name)),
    ).toEqual([]);

    const limitsSpans = new Set(
      collectInlineCodeSpans([
        parseMarkdown(
          readRepoUtf8("docs", "reference", "limits-and-timeouts.md"),
        ),
      ]),
    );
    const scalarExports = Object.entries(contracts)
      .filter(
        ([key, value]) =>
          /^[A-Z0-9_]+$/.test(key) &&
          (typeof value === "number" || typeof value === "string") &&
          !key.endsWith("_EVENT") &&
          !key.startsWith("INTERRUPTED_") &&
          key !== "COMMAND_FAILURE_CODES" &&
          key !== "DESKTOP_SETTINGS_KEYS" &&
          key !== "INLINE_CODE_COMMENT_INSTRUCTIONS",
      )
      .map(([key]) => key)
      .sort();
    expect(scalarExports.length).toBeGreaterThanOrEqual(70);
    expect(scalarExports.filter((key) => !limitsSpans.has(key))).toEqual([]);

    const providersTree = parseMarkdown(
      readRepoUtf8("docs", "reference", "providers.md"),
    );
    const documentedProviders = new Set(
      collectTableInlineCodeSpans(
        extractH2SectionNodes(providersTree, "静态能力基线"),
        0,
      ),
    );
    expect(
      Object.keys(contracts.DEFAULT_PROVIDER_CAPABILITIES).filter(
        (provider) => !documentedProviders.has(provider),
      ),
    ).toEqual([]);
    const providerSpans = new Set(collectInlineCodeSpans([providersTree]));
    expect(
      Object.values(contracts.DEFAULT_PROVIDER_ACCENT_COLOR).filter(
        (color) => !providerSpans.has(color),
      ),
    ).toEqual([]);
  });

  test("docs/architecture/*.md backtick workspace paths exist with matching file or directory type", () => {
    const archDir = join(REPO_ROOT, "docs", "architecture");
    const files = readdirSync(archDir)
      .filter((name) => name.endsWith(".md"))
      .sort();
    const broken: string[] = [];
    for (const file of files) {
      const tree = parseMarkdown(readRepoUtf8("docs", "architecture", file));
      for (const rawSpan of collectInlineCodeSpans([tree])) {
        if (
          !rawSpan.includes("/") ||
          /[ *<]/.test(rawSpan) ||
          rawSpan.includes("...") ||
          /^(?:http|pamu:\/\/|refs\/|\.|@)/.test(rawSpan)
        ) {
          continue;
        }
        const resolved = resolveArchitecturePath(rawSpan);
        if (!resolved) continue;
        const expectsDir = rawSpan.endsWith("/");
        if (!existsSync(resolved)) {
          broken.push(`${file}: missing path "${rawSpan}"`);
          continue;
        }
        const stat = statSync(resolved);
        if (expectsDir && !stat.isDirectory()) {
          broken.push(`${file}: expected directory for "${rawSpan}"`);
        } else if (!expectsDir && stat.isDirectory()) {
          broken.push(
            `${file}: expected file for "${rawSpan}" (append trailing '/')`,
          );
        }
      }
    }
    expect(broken).toEqual([]);
  });
});
