/**
 * Unit tests for workspace-bounded Markdown file/folder link parsing, inline-code path heuristics,
 * CJK bare-URL normalization, code-fence title extraction, and heading slugification.
 */
import { describe, expect, test } from "bun:test";
import {
  isCandidateMarkdownFileTarget,
  normalizeMarkdownCjkBareUrls,
  parseCodeFenceTitle,
  parseFileLinkPosition,
  resolveInlineCodeFileTarget,
  resolveWorkspaceMarkdownTarget,
  slugifyMarkdownHeading,
} from "@/lib/markdown-links";

const WIN_ROOT = "C:\\workspace\\pamu";
const POSIX_ROOT = "/workspace/pamu";

describe("parseFileLinkPosition", () => {
  test("parses GitHub #L anchors and colon line/column/range suffixes", () => {
    expect(parseFileLinkPosition("src/App.tsx#L12")).toEqual({
      pathPart: "src/App.tsx",
      line: 12,
    });
    expect(parseFileLinkPosition("src/App.tsx#L12-L24")).toEqual({
      pathPart: "src/App.tsx",
      line: 12,
      endLine: 24,
    });
    expect(parseFileLinkPosition("src/App.tsx#L12C5")).toEqual({
      pathPart: "src/App.tsx",
      line: 12,
      column: 5,
    });
    expect(parseFileLinkPosition("src/App.tsx:42:9")).toEqual({
      pathPart: "src/App.tsx",
      line: 42,
      column: 9,
    });
    expect(parseFileLinkPosition("src/App.tsx:10-20")).toEqual({
      pathPart: "src/App.tsx",
      line: 10,
      endLine: 20,
    });
    expect(parseFileLinkPosition("C:\\workspace\\pamu\\src\\App.tsx")).toEqual({
      pathPart: "C:\\workspace\\pamu\\src\\App.tsx",
    });
  });
});

describe("resolveWorkspaceMarkdownTarget", () => {
  test("resolves relative paths, file:// URIs, subdirectory baseDir paths, \\\\?\\ prefixes, and in-root paths", () => {
    expect(
      resolveWorkspaceMarkdownTarget(
        "apps/desktop/ui/App.tsx#L10-L20",
        WIN_ROOT,
      ),
    ).toEqual({
      relativePath: "apps/desktop/ui/App.tsx",
      basename: "App.tsx",
      explicitDirectory: false,
      line: 10,
      endLine: 20,
    });
    expect(
      resolveWorkspaceMarkdownTarget(
        "\\\\?\\C:\\workspace\\pamu\\Cargo.toml:5",
        WIN_ROOT,
      ),
    ).toEqual({
      relativePath: "Cargo.toml",
      basename: "Cargo.toml",
      explicitDirectory: false,
      line: 5,
    });
    expect(
      resolveWorkspaceMarkdownTarget("user/guide.md", POSIX_ROOT, "docs"),
    ).toEqual({
      relativePath: "docs/user/guide.md",
      basename: "guide.md",
      explicitDirectory: false,
    });
    expect(
      resolveWorkspaceMarkdownTarget(
        "file:///C:/workspace/pamu/Cargo.toml:5",
        WIN_ROOT,
      ),
    ).toEqual({
      relativePath: "Cargo.toml",
      basename: "Cargo.toml",
      explicitDirectory: false,
      line: 5,
    });
    expect(
      resolveWorkspaceMarkdownTarget(
        "C:\\workspace\\pamu\\docs\\architecture\\",
        WIN_ROOT,
      ),
    ).toEqual({
      relativePath: "docs/architecture",
      basename: "architecture",
      explicitDirectory: true,
    });
    expect(
      resolveWorkspaceMarkdownTarget("./guide.md", POSIX_ROOT, "docs/user"),
    ).toEqual({
      relativePath: "docs/user/guide.md",
      basename: "guide.md",
      explicitDirectory: false,
    });
  });

  test("allows nested .git/<file> read-only targets while rejecting bare .git dirs, NTFS aliases, traversal, and unsafe schemes", () => {
    expect(resolveWorkspaceMarkdownTarget(".git/config", WIN_ROOT)).toEqual({
      relativePath: ".git/config",
      basename: "config",
      explicitDirectory: false,
    });
    expect(
      resolveWorkspaceMarkdownTarget(".git/hooks/pre-commit#L10", POSIX_ROOT),
    ).toEqual({
      relativePath: ".git/hooks/pre-commit",
      basename: "pre-commit",
      explicitDirectory: false,
      line: 10,
    });
    expect(
      resolveWorkspaceMarkdownTarget(
        "C:\\workspace\\pamu\\.git\\HEAD",
        WIN_ROOT,
      ),
    ).toEqual({
      relativePath: ".git/HEAD",
      basename: "HEAD",
      explicitDirectory: false,
    });
    expect(resolveInlineCodeFileTarget(".git/config", WIN_ROOT)).toMatchObject({
      relativePath: ".git/config",
      basename: "config",
    });
    expect(
      resolveInlineCodeFileTarget(".git/hooks/pre-commit", POSIX_ROOT),
    ).toMatchObject({
      relativePath: ".git/hooks/pre-commit",
      basename: "pre-commit",
    });

    for (const rejected of [
      "../outside.ts",
      ".git",
      ".git/",
      ".git/hooks/",
      ".git./config",
      ".git /config",
      "GIT~1/config",
      ".git:stream/config",
      "../.git/config",
      "C:\\Windows\\System32\\cmd.exe",
    ]) {
      expect(resolveWorkspaceMarkdownTarget(rejected, WIN_ROOT)).toBeNull();
    }
    expect(
      resolveWorkspaceMarkdownTarget("file:///etc/passwd", POSIX_ROOT),
    ).toBeNull();
    expect(isCandidateMarkdownFileTarget("javascript:alert(1)")).toBe(false);
    expect(isCandidateMarkdownFileTarget("data:text/html,<h1>x</h1>")).toBe(
      false,
    );
  });
});

describe("resolveInlineCodeFileTarget", () => {
  test("recognizes high-confidence workspace file paths and line-anchored names", () => {
    expect(
      resolveInlineCodeFileTarget("apps/desktop/ui/App.tsx", WIN_ROOT),
    ).toMatchObject({
      relativePath: "apps/desktop/ui/App.tsx",
      basename: "App.tsx",
    });
    expect(
      resolveInlineCodeFileTarget("core/runtime/src/lib.rs:88", WIN_ROOT),
    ).toMatchObject({
      relativePath: "core/runtime/src/lib.rs",
      line: 88,
    });
    expect(resolveInlineCodeFileTarget("App.tsx:42", WIN_ROOT)).toMatchObject({
      relativePath: "App.tsx",
      line: 42,
    });
    expect(resolveInlineCodeFileTarget("Makefile#L10", WIN_ROOT)).toMatchObject(
      {
        relativePath: "Makefile",
        line: 10,
      },
    );
  });

  test("rejects hosts/ports, versions, shell variables, bare filenames, and CLI commands", () => {
    for (const candidate of [
      "localhost:3000",
      "127.0.0.1:5173",
      "example.com:8080",
      "anthropic/claude-3.5-sonnet",
      "bin/python3.12",
      "$HOME/.zshrc",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: intentional literal shell variable fixture
      "${HOME}/.zshrc",
      "$dir/a.ts",
      "example.cn:8080",
      "127.0.0.1:8080/api.json",
      "host.local:8080/a.json",
      "/workspace/pamu/src/",
      "App.tsx",
      "src/dir/",
      "npm run build",
      "https://example.com/a.ts",
      "foo.ts && bar.ts",
      "src/.../file.ts",
    ]) {
      expect(resolveInlineCodeFileTarget(candidate, WIN_ROOT)).toBeNull();
    }
  });
});

describe("normalizeMarkdownCjkBareUrls", () => {
  test("wraps bare URLs adjacent to CJK text while skipping code fences and backticks", () => {
    expect(
      normalizeMarkdownCjkBareUrls("请访问https://example.com/docs，查看详情"),
    ).toBe("请访问<https://example.com/docs>，查看详情");
    expect(
      normalizeMarkdownCjkBareUrls(
        "示例 `https://example.com/raw`，以及\n```\nhttps://example.com/fence，不改\n```\n> ```\n> https://example.com/quoted，不改\n> ```\n\n行内 ```inline``` 之后https://example.com/after，要改",
      ),
    ).toBe(
      "示例 `https://example.com/raw`，以及\n```\nhttps://example.com/fence，不改\n```\n> ```\n> https://example.com/quoted，不改\n> ```\n\n行内 ```inline``` 之后<https://example.com/after>，要改",
    );
  });
});

describe("parseCodeFenceTitle and slugifyMarkdownHeading", () => {
  test("extracts authored titles and file path tokens while ignoring highlight metadata", () => {
    expect(parseCodeFenceTitle('title="src/a.ts"')).toBe("src/a.ts");
    expect(parseCodeFenceTitle("file=core/lib.rs {1-3}")).toBe("core/lib.rs");
    expect(parseCodeFenceTitle("apps/desktop/ui/App.tsx showLineNumbers")).toBe(
      "apps/desktop/ui/App.tsx",
    );
    expect(parseCodeFenceTitle("{1,3-5} linenos")).toBeNull();
  });

  test("slugifies Latin and CJK headings deterministically", () => {
    expect(slugifyMarkdownHeading("Hello, World! 2")).toBe("hello-world-2");
    expect(slugifyMarkdownHeading("1. 架构概览与链接")).toBe(
      "1-架构概览与链接",
    );
  });
});
