/**
 * Verification tests for repository documentation alignment, strict single-parent
 * tree indexing, zero cross-references, ADR range sync, and zero stale legacy paths.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

import {
  extractH2SectionNodes,
  extractListItemRelativeLinks,
  extractRelativeLinksFromNodes,
  parseMarkdown,
} from "./markdown-ast";
import { REPO_ROOT, readRepoUtf8 } from "./support";

// Extracts local relative Markdown link targets via GFM mdast (ignoring code blocks and inline code).
function extractRelativeMarkdownLinks(
  markdown: string,
  includeHtmlHref = false,
): string[] {
  return extractRelativeLinksFromNodes(
    [parseMarkdown(markdown)],
    includeHtmlHref,
  );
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

describe("Documentation tree and entry-point alignment", () => {
  test("README.md and README.zh-CN.md keep valid bilingual links and core release/feedback entry points", () => {
    const readme = readRepoUtf8("README.md");
    const zhReadme = readRepoUtf8("README.zh-CN.md");

    expect(readme).toContain("README.zh-CN.md");
    expect(zhReadme).toContain("README.md");

    for (const content of [readme, zhReadme]) {
      expect(content).toContain("./docs/README.md");
      expect(content).toContain(
        "https://github.com/Buktal/pamu/releases/latest",
      );
      expect(content).toContain(
        "https://github.com/Buktal/pamu/issues/new?template=bug_report.yml",
      );
      expect(content).toContain(
        "https://github.com/Buktal/pamu/discussions/categories/ideas",
      );
      expect(content).toContain("LICENSE");

      for (const target of extractRelativeMarkdownLinks(content, true)) {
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

  test("docs/README.md preserves top-level section ordering and ROADMAP keeps Step 17 open", () => {
    const docsIndex = readRepoUtf8("docs", "README.md");
    expect(docsIndex).toContain("user/guide.md");
    const archPos = docsIndex.indexOf("## 架构");
    const collabPos = docsIndex.indexOf("## 协作");
    const releasePos = docsIndex.indexOf("## 发布");
    expect(archPos).toBeGreaterThan(-1);
    expect(collabPos).toBeGreaterThan(archPos);
    expect(releasePos).toBeGreaterThan(collabPos);

    const roadmap = readRepoUtf8("docs", "ROADMAP.md");
    const step17Line = roadmap
      .split(/\r?\n/)
      .find((line) => line.startsWith("| 17 "));
    expect(step17Line).toBeDefined();
    expect(step17Line).not.toContain("（已完成）");
  });

  test("docs/ maintains a reachable unique-parent tree index with zero cross-references, stale paths, or ADR range drift", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const allDocs = collectMarkdownFiles(docsRoot, docsRoot);

    const indexChildren = new Map<string, string[]>();
    indexChildren.set(
      "README.md",
      extractIndexBulletTargets(
        docsRoot,
        "README.md",
        readFileSync(join(docsRoot, "README.md"), "utf8"),
      ),
    );
    indexChildren.set(
      "architecture/overview.md",
      extractIndexBulletTargets(
        docsRoot,
        "architecture/overview.md",
        readFileSync(join(docsRoot, "architecture", "overview.md"), "utf8"),
        "模块文档",
      ),
    );
    indexChildren.set(
      "adr/README.md",
      extractIndexBulletTargets(
        docsRoot,
        "adr/README.md",
        readFileSync(join(docsRoot, "adr", "README.md"), "utf8"),
      ),
    );
    indexChildren.set(
      "reference/README.md",
      extractIndexBulletTargets(
        docsRoot,
        "reference/README.md",
        readFileSync(join(docsRoot, "reference", "README.md"), "utf8"),
      ),
    );

    const rootChildren = indexChildren.get("README.md") ?? [];
    expect(rootChildren).toContain("architecture/overview.md");
    expect(rootChildren).toContain("adr/README.md");
    expect(rootChildren).toContain("reference/README.md");
    expect(rootChildren).not.toContain("architecture/agent-runtime.md");
    expect(rootChildren).not.toContain("architecture/ui-layer.md");
    expect(rootChildren.some((c) => c.startsWith("adr/0"))).toBe(false);
    expect(
      rootChildren.some(
        (c) => c.startsWith("reference/") && c !== "reference/README.md",
      ),
    ).toBe(false);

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
      if (doc === "README.md") continue;
      expect(parents.get(doc)).toHaveLength(1);
    }

    for (const doc of allDocs) {
      const docPath = join(docsRoot, doc);
      const content = readFileSync(docPath, "utf8");
      const allowedTargets = new Set(indexChildren.get(doc) ?? []);
      for (const target of extractRelativeMarkdownLinks(content, true)) {
        const resolved = resolve(dirname(docPath), target);
        expect(existsSync(resolved)).toBe(true);
        const relToDocs = relative(docsRoot, resolved).split("\\").join("/");
        if (relToDocs.endsWith(".md")) {
          expect(relToDocs.startsWith("..")).toBe(false);
          expect(allowedTargets.has(relToDocs)).toBe(true);
        }
      }
    }

    const glossaryMdTargets = extractRelativeMarkdownLinks(
      readRepoUtf8("GLOSSARY.md"),
      true,
    ).filter((target) => target.endsWith(".md"));
    expect(glossaryMdTargets).toEqual([]);

    const stalePatterns = [
      /(?<![-\w/])core\/bindings\b/,
      /(?<![-\w/])core\/src\//,
      /(?<![-\w/])core\/tests\//,
      /(?<![-\w/])ui\/agent\/testing\.ts\b/,
      /(?<![-\w/])ui\/lib\/i18n\.ts\b/,
      /\bstep12_acceptance\.rs\b/,
      /\bstep13_acceptance\.rs\b/,
      /\.github\/scripts\b/,
      /内置精装/,
      /Settings\s*(?:→|->)\s*Providers/,
      /设置\s*(?:→|->)\s*Provider\b/,
    ];
    for (const archFile of ["overview.md", "ui-layer.md", "agent-runtime.md"]) {
      const withoutUrls = readRepoUtf8(
        "docs",
        "architecture",
        archFile,
      ).replace(/https?:\/\/\S+/g, "");
      for (const stale of stalePatterns) {
        expect(withoutUrls).not.toMatch(stale);
      }
    }

    const adrNumbers = readdirSync(join(docsRoot, "adr"))
      .map((name) => /^(\d{4})-.*\.md$/.exec(name)?.[1])
      .filter((num): num is string => Boolean(num))
      .sort();
    expect(adrNumbers.length).toBeGreaterThanOrEqual(1);
    const expectedAdrRange = `ADR ${adrNumbers[0]}–${adrNumbers[adrNumbers.length - 1]}`;
    expect(readRepoUtf8("docs", "README.md")).toContain(expectedAdrRange);
    expect(readRepoUtf8("docs", "architecture", "agent-runtime.md")).toContain(
      expectedAdrRange,
    );
  });
});
