/**
 * Documentation tree and single-source reference synchronization tests.
 * Uses GFM `mdast` (`./markdown-ast`) and Rust-generated `@pamu/contracts` exports
 * (including `DESKTOP_SETTINGS_KEYS` and `COMMAND_FAILURE_CODES`) with zero `oxc-parser`
 * or `brace-expansion` dependencies.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import * as contracts from "@pamu/contracts";
import { APP_SHORTCUTS } from "@pamu/desktop/shortcuts";
import {
  collectInlineCodeSpans,
  collectTableInlineCodeSpans,
  extractH2SectionNodes,
  extractListItemRelativeLinks,
  extractRelativeLinksFromNodes,
  parseMarkdown,
} from "./markdown-ast";
import { REPO_ROOT, readRepoUtf8 } from "./support";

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
      const links = extractRelativeLinksFromNodes(
        [parseMarkdown(content)],
        true,
      );
      for (const target of links) {
        const resolved = resolve(REPO_ROOT, target);
        expect(existsSync(resolved)).toBe(true);
        const rel = relative(REPO_ROOT, resolved).split("\\").join("/");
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
        expect(existsSync(join(docsRoot, child))).toBe(true);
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
      const links = extractRelativeLinksFromNodes(
        [parseMarkdown(readFileSync(docPath, "utf8"))],
        true,
      );
      for (const target of links) {
        const resolved = resolve(dirname(docPath), target);
        expect(existsSync(resolved)).toBe(true);
        const relToDocs = relative(docsRoot, resolved).split("\\").join("/");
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
          key !== "DESKTOP_SETTINGS_KEYS",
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
