/**
 * Verification tests for repository documentation alignment, strict single-parent
 * tree indexing, zero cross-references, and zero stale paths or workstation leaks.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

// Strips fenced code blocks and inline code spans before scanning Markdown links.
function stripCodeContent(markdown: string): string {
  return markdown.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
}

// Extracts local relative Markdown link targets (inline, reference definitions, and optional hrefs).
function extractRelativeMarkdownLinks(
  markdown: string,
  includeHtmlHref = false,
): string[] {
  const plain = stripCodeContent(markdown);
  const targets: string[] = [];

  // Extracts path portion of a non-external, non-anchor link target.
  const pushTarget = (raw: string): void => {
    const trimmed = raw.trim().replace(/^<|>$/g, "");
    if (
      !trimmed ||
      trimmed.startsWith("#") ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
    ) {
      return;
    }
    const withoutTitle = trimmed.split(/\s+/)[0];
    const withoutFragment = withoutTitle.split("#")[0];
    if (withoutFragment) {
      targets.push(withoutFragment);
    }
  };

  for (const match of plain.matchAll(/!?\[[^\]]*\]\(([^)]+)\)/g)) {
    pushTarget(match[1]);
  }
  for (const match of plain.matchAll(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*(\S+)/gm)) {
    pushTarget(match[1]);
  }
  if (includeHtmlHref) {
    for (const match of plain.matchAll(/href\s*=\s*["']([^"']+)["']/g)) {
      pushTarget(match[1]);
    }
  }
  return targets;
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

// Extracts direct child doc paths listed in bullet items (`- [...]`) of an index markdown snippet.
function extractIndexBulletTargets(
  docsRoot: string,
  indexRelPath: string,
  markdownSection: string,
): string[] {
  const indexDir = dirname(join(docsRoot, indexRelPath));
  const bulletLines = markdownSection
    .split(/\r?\n/)
    .filter((line) => /^\s*-\s+/.test(line))
    .join("\n");
  const targets = extractRelativeMarkdownLinks(bulletLines)
    .map((target) =>
      relative(docsRoot, resolve(indexDir, target)).split("\\").join("/"),
    )
    .filter((rel) => rel.endsWith(".md") && !rel.startsWith(".."));
  return [...new Set(targets)];
}

describe("Early Preview documentation alignment", () => {
  test("README.md (English primary) and README.zh-CN.md stay aligned with bilingual links, downloads, feedback, and license", () => {
    const readmePath = join(REPO_ROOT, "README.md");
    const zhReadmePath = join(REPO_ROOT, "README.zh-CN.md");
    const readme = readFileSync(readmePath, "utf8");
    const zhReadme = readFileSync(zhReadmePath, "utf8");

    expect(readme).toContain("README.zh-CN.md");
    expect(readme).toContain("Pamu Error ID");
    expect(readme).toContain("Diagnostic Bundle");
    expect(zhReadme).toContain("README.md");
    expect(zhReadme).toContain("Pamu 错误编号");
    expect(zhReadme).toContain("诊断包");

    for (const content of [readme, zhReadme]) {
      expect(content).toContain("Early Preview");
      expect(content).not.toContain("第 29 步");
      expect(content).toContain(
        "https://github.com/Buktal/pamu/releases/latest",
      );
      expect(content).toContain("./docs/README.md");
      expect(content).toContain(
        "https://github.com/Buktal/pamu/issues/new?template=bug_report.yml",
      );
      expect(content).toContain(
        "https://github.com/Buktal/pamu/discussions/categories/ideas",
      );
      expect(content).toContain("LICENSE");

      for (const provider of [
        "Claude Code",
        "Codex",
        "Antigravity",
        "OpenCode",
        "Pi",
        "ACP",
      ]) {
        expect(content).toContain(provider);
      }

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

  test("docs/user/guide.md exists and covers installers, checksums, OS bypass, Providers, updater, and bug reporting", () => {
    const installGuidePath = join(REPO_ROOT, "docs", "user", "guide.md");
    expect(existsSync(installGuidePath)).toBe(true);

    const content = readFileSync(installGuidePath, "utf8");

    expect(content).toContain("SHA256SUMS");
    expect(content).toContain("Get-FileHash");
    expect(content).toContain("shasum -a 256");
    expect(content).toContain("sha256sum");
    expect(content).toContain("SmartScreen");
    expect(content).toContain("Gatekeeper");
    expect(content).toContain("xattr -dr com.apple.quarantine");
    expect(content).toContain("Ed25519");
    expect(content).toContain("Node.js 18.14+");
    expect(content).toContain(".deb");
    expect(content).toContain(".AppImage");
    expect(content).toContain("Pamu 错误编号");
    expect(content).toContain("诊断包");
    expect(content).toContain("10 MiB");
    expect(content).toContain("https://github.com/Buktal/pamu/releases/latest");
    expect(content).toContain(
      "https://github.com/Buktal/pamu/issues/new?template=bug_report.yml",
    );
    expect(content).toContain(
      "https://github.com/Buktal/pamu/discussions/categories/ideas",
    );

    for (const provider of [
      "Claude Code",
      "Codex",
      "Antigravity",
      "OpenCode",
      "Pi",
      "ACP",
    ]) {
      expect(content).toContain(provider);
    }

    const guideDir = join(REPO_ROOT, "docs", "user");
    for (const target of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(guideDir, target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("docs/release/publishing-and-signing.md documents 0.x non-prerelease SemVer, <details> release notes, and public latest.json check", () => {
    const runbookPath = join(
      REPO_ROOT,
      "docs",
      "release",
      "publishing-and-signing.md",
    );
    const content = readFileSync(runbookPath, "utf8");

    expect(content).toContain("Pamu vX.Y.Z");
    expect(content).toContain("build-release-notes.mjs");
    expect(content).toContain("<details>");
    expect(content).toContain("Full changelog");
    expect(content).toContain("latest.json");
    expect(content).toMatch(/0\.1\.0/);
    expect(content).toMatch(/非\s*Prerelease|non-prerelease/i);
    expect(content).toMatch(/公开|Public/);

    const releaseDir = join(REPO_ROOT, "docs", "release");
    for (const target of extractRelativeMarkdownLinks(content)) {
      const resolved = resolve(releaseDir, target);
      expect(existsSync(resolved)).toBe(true);
    }
  });

  test("docs/README.md links docs/user/guide.md, preserves tree index order, resolves all links, and ROADMAP keeps Step 17 open", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const docsIndex = readFileSync(join(docsRoot, "README.md"), "utf8");

    expect(docsIndex).toContain("user/guide.md");
    const archPos = docsIndex.indexOf("## 架构");
    const collabPos = docsIndex.indexOf("## 协作");
    const releasePos = docsIndex.indexOf("## 发布");
    expect(archPos).toBeGreaterThan(-1);
    expect(collabPos).toBeGreaterThan(archPos);
    expect(releasePos).toBeGreaterThan(collabPos);

    for (const target of extractRelativeMarkdownLinks(docsIndex)) {
      const resolved = resolve(docsRoot, target);
      expect(existsSync(resolved)).toBe(true);
    }

    const roadmap = readFileSync(join(docsRoot, "ROADMAP.md"), "utf8");
    const step17Line = roadmap
      .split(/\r?\n/)
      .find((line) => line.startsWith("| 17 "));
    expect(step17Line).toBeDefined();
    expect(step17Line).not.toContain("（已完成）");
  });

  test("docs/ maintains a reachable unique-parent tree index with zero cross-references, workstation leaks, or stale paths", () => {
    const docsRoot = join(REPO_ROOT, "docs");
    const allDocs = collectMarkdownFiles(docsRoot, docsRoot);

    // Define each index document's direct-child index section.
    const indexChildren = new Map<string, string[]>();
    indexChildren.set(
      "README.md",
      extractIndexBulletTargets(
        docsRoot,
        "README.md",
        readFileSync(join(docsRoot, "README.md"), "utf8"),
      ),
    );
    const overviewMd = readFileSync(
      join(docsRoot, "architecture", "overview.md"),
      "utf8",
    );
    const overviewChildSection = overviewMd.split("## 模块文档")[1] ?? "";
    indexChildren.set(
      "architecture/overview.md",
      extractIndexBulletTargets(
        docsRoot,
        "architecture/overview.md",
        overviewChildSection,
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

    // Root index must delegate to direct sub-indexes and never flatten child docs.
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

    // Traverse tree from `README.md` and assert every doc is reachable with a unique parent index.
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

    const unreachable = allDocs.filter((doc) => !visited.has(doc));
    expect(unreachable).toEqual([]);
    for (const doc of allDocs) {
      if (doc === "README.md") continue;
      expect(parents.get(doc)).toHaveLength(1);
    }

    // Enforce strict parent->direct-child links only across every doc under `docs/` and standalone root docs.
    const leakPattern =
      /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^/\s`)"']+|(?<![A-Za-z0-9_.-])\/(?:Users|home)\/[^/\s`)"']+|(?<![A-Za-z0-9_])\.(?:local\/(?!share\b)|references\/)/;
    for (const doc of allDocs) {
      const docPath = join(docsRoot, doc);
      const content = readFileSync(docPath, "utf8");
      const withoutUrls = content.replace(/https?:\/\/\S+/g, "");
      expect(withoutUrls).not.toMatch(leakPattern);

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

    for (const standaloneRoot of ["GLOSSARY.md"]) {
      const content = readFileSync(join(REPO_ROOT, standaloneRoot), "utf8");
      const withoutUrls = content.replace(/https?:\/\/\S+/g, "");
      expect(withoutUrls).not.toMatch(leakPattern);
      const mdTargets = extractRelativeMarkdownLinks(content, true).filter(
        (target) => target.endsWith(".md"),
      );
      expect(mdTargets).toEqual([]);
    }

    for (const rootGuide of ["DESIGN.md", "AGENTS.md"]) {
      const content = readFileSync(join(REPO_ROOT, rootGuide), "utf8");
      const withoutUrls = content.replace(/https?:\/\/\S+/g, "");
      expect(withoutUrls).not.toMatch(leakPattern);
    }

    // Architecture and canonical docs must contain zero legacy paths or retired UI/terminology labels.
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
      const archPath = join(docsRoot, "architecture", archFile);
      const content = readFileSync(archPath, "utf8");
      const withoutUrls = content.replace(/https?:\/\/\S+/g, "");
      for (const stale of stalePatterns) {
        expect(withoutUrls).not.toMatch(stale);
      }
    }
  });
});
