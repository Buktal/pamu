/**
 * Behavior tests for Markdown safety guards, KaTeX dollar normalization, GFM table serialization,
 * bounded Shiki syntax highlight caching, and controlled external content rendering.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { LRUCache } from "lru-cache";
import {
  getCachedCodeTokens,
  type HighlightedCodeResult,
  highlightCodeToTokens,
  MAX_SHIKI_CACHE_ENTRIES,
  normalizeCodeLanguage,
} from "@/components/markdown/code/shikiHighlighter";
import { MarkdownContent } from "@/components/markdown/MarkdownContent";
import {
  buildMarkdownTableText,
  computeHorizontalEdgeShadow,
  MarkdownTableDataCell,
  MarkdownTableHeaderCell,
} from "@/components/markdown/MarkdownTable";
import {
  computeTextRunMatchRanges,
  type DomMatchCandidate,
  findCaseInsensitiveSpans,
  isSpanInNonRenderedMarkdownSyntax,
  normalizeSearchNeedle,
  resolveActiveDomMatchIndex,
} from "@/components/markdown/markdownFindHighlight";
import {
  classifyExternalUrl,
  classifyMarkdownImageSource,
  escapeRawHtmlRemarkPlugin,
  trimTrailingSingleNewline,
} from "@/components/markdown/markdownSafety";
import {
  ensureMarkdownMathPluginLoaded,
  normalizeSingleDollarMath,
} from "@/components/markdown/math/markdownMath";
import { TooltipProvider } from "@/components/ui/tooltip";

describe("markdownSafety", () => {
  test("allows only http, https, and mailto URLs and blocks unsafe protocols", () => {
    expect(classifyExternalUrl("https://docs.example.com/guide?a=1")).toEqual({
      kind: "allowed",
      url: "https://docs.example.com/guide?a=1",
      protocol: "https:",
      hostLabel: "docs.example.com",
    });
    expect(classifyExternalUrl("http://localhost:3000/test")).toEqual({
      kind: "allowed",
      url: "http://localhost:3000/test",
      protocol: "http:",
      hostLabel: "localhost:3000",
    });
    expect(classifyExternalUrl("mailto:team@example.com")).toEqual({
      kind: "allowed",
      url: "mailto:team@example.com",
      protocol: "mailto:",
      hostLabel: "team@example.com",
    });

    for (const blocked of [
      "javascript:alert(1)",
      "JAVASCRIPT:void(0)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
      "vbscript:msgbox(1)",
      "blob:https://example.com/1",
      "https://",
      "mailto:",
      "https://example.com/\nfoo",
      "/relative/path",
      "",
      undefined,
    ]) {
      expect(classifyExternalUrl(blocked).kind).toBe("blocked");
    }
  });

  test("classifies https images for inline rendering, keeps http as link cards, and blocks unsafe sources", () => {
    expect(
      classifyMarkdownImageSource("https://cdn.example.com/assets/diagram.png"),
    ).toEqual({
      kind: "external-https",
      url: "https://cdn.example.com/assets/diagram.png",
      hostLabel: "cdn.example.com",
    });
    expect(
      classifyMarkdownImageSource("http://insecure.example.com/diagram.png"),
    ).toEqual({
      kind: "external",
      url: "http://insecure.example.com/diagram.png",
      hostLabel: "insecure.example.com",
    });
    expect(
      classifyMarkdownImageSource(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      ),
    ).toMatchObject({ kind: "inline-safe" });
    expect(
      classifyMarkdownImageSource("blob:http://localhost:1420/abc"),
    ).toMatchObject({ kind: "inline-safe" });

    expect(classifyMarkdownImageSource("file:///C:/secret.png")).toEqual({
      kind: "workspace-local",
      rawPath: "file:///C:/secret.png",
    });

    for (const blocked of [
      "https://tauri.localhost/secret.png",
      "https://sub.tauri.localhost/secret.png",
      "data:image/svg+xml,<svg onload=alert(1)>",
      "data:text/html,<script>alert(1)</script>",
      "javascript:alert(1)",
      "not-a-url",
      "",
      undefined,
    ]) {
      expect(classifyMarkdownImageSource(blocked).kind).toBe("blocked");
    }
  });

  test("trims at most one trailing newline from fenced code blocks", () => {
    expect(trimTrailingSingleNewline("const x = 1;\n")).toBe("const x = 1;");
    expect(trimTrailingSingleNewline("const x = 1;\r\n")).toBe("const x = 1;");
    expect(trimTrailingSingleNewline("const x = 1;\n\n")).toBe(
      "const x = 1;\n",
    );
    expect(trimTrailingSingleNewline("const x = 1;")).toBe("const x = 1;");
  });

  test("converts raw HTML mdast nodes into inert literal text nodes", () => {
    const tree = {
      type: "root",
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: "Before " },
            { type: "html", value: "<script>alert(1)</script>" },
            { type: "html", value: "<img src=x onerror=alert(1)>" },
          ],
        },
        { type: "html", value: '<iframe src="https://evil.com"></iframe>' },
      ],
    };
    const transform = escapeRawHtmlRemarkPlugin();
    transform(tree);

    expect(tree.children[0]?.children?.[1]).toEqual({
      type: "text",
      value: "<script>alert(1)</script>",
    });
    expect(tree.children[0]?.children?.[2]).toEqual({
      type: "text",
      value: "<img src=x onerror=alert(1)>",
    });
    expect(tree.children[1]).toEqual({
      type: "text",
      value: '<iframe src="https://evil.com"></iframe>',
    });
  });
});

describe("markdownMath single-dollar guard", () => {
  test("protects currency ranges and shell environment variables from math parsing", () => {
    expect(normalizeSingleDollarMath("Price is $5-$10 today.")).toBe(
      "Price is \\$5-$10 today.",
    );
    expect(normalizeSingleDollarMath("Between $5 and $10 total.")).toBe(
      "Between \\$5 and $10 total.",
    );
    expect(normalizeSingleDollarMath("Inspect $HOME and $PATH first.")).toBe(
      "Inspect \\$HOME and $PATH first.",
    );
    expect(
      normalizeSingleDollarMath("Path is $HOME/$PATH or $HOME:$PATH."),
    ).toBe("Path is \\$HOME/\\$PATH or \\$HOME:$PATH.");
    expect(
      normalizeSingleDollarMath("Export $API_KEY before $DATABASE_URL."),
    ).toBe("Export \\$API_KEY before $DATABASE_URL.");
  });

  test("preserves valid inline and display math while leaving code fences untouched", () => {
    expect(normalizeSingleDollarMath("Energy is $E = mc^2$ in physics.")).toBe(
      "Energy is $E = mc^2$ in physics.",
    );
    expect(
      normalizeSingleDollarMath("Vector $\\alpha + \\beta$ and $x$."),
    ).toBe("Vector $\\alpha + \\beta$ and $x$.");
    expect(normalizeSingleDollarMath("$$\n\\sum_{i=1}^n i\n$$")).toBe(
      "$$\n\\sum_{i=1}^n i\n$$",
    );

    const fenced = "```bash\necho $HOME $PATH\n```\nInline `$5-$10` stays raw.";
    expect(normalizeSingleDollarMath(fenced)).toBe(fenced);
  });
});

describe("markdownTableUtils", () => {
  test("serializes table rows to escaped GFM Markdown", () => {
    const md = buildMarkdownTableText([
      ["Provider", "Command", "Notes"],
      ["Claude Code", "claude | sdk", "Line 1\nLine 2"],
      ["Codex", "codex app-server", "JSON-RPC"],
    ]);
    expect(md).toBe(
      [
        "| Provider | Command | Notes |",
        "| --- | --- | --- |",
        "| Claude Code | claude \\| sdk | Line 1 Line 2 |",
        "| Codex | codex app-server | JSON-RPC |",
      ].join("\n"),
    );
  });

  test("computes horizontal scroll edge shadow states accurately", () => {
    expect(
      computeHorizontalEdgeShadow({
        scrollLeft: 0,
        clientWidth: 500,
        scrollWidth: 500,
      }),
    ).toBe("none");
    expect(
      computeHorizontalEdgeShadow({
        scrollLeft: 0,
        clientWidth: 400,
        scrollWidth: 700,
      }),
    ).toBe("right");
    expect(
      computeHorizontalEdgeShadow({
        scrollLeft: 120,
        clientWidth: 400,
        scrollWidth: 700,
      }),
    ).toBe("both");
    expect(
      computeHorizontalEdgeShadow({
        scrollLeft: 300,
        clientWidth: 400,
        scrollWidth: 700,
      }),
    ).toBe("left");
  });

  test("aligns table cell leading code chips and fullscreen dialog header/column rails", () => {
    const headerHtml = renderToStaticMarkup(
      createElement(MarkdownTableHeaderCell, null, "目录"),
    );
    const cellHtml = renderToStaticMarkup(
      createElement(MarkdownTableDataCell, null, "D:\\Project"),
    );
    expect(headerHtml).toContain("[&amp;&gt;code:first-child]:ml-0");
    expect(headerHtml).toContain(
      "[&amp;&gt;[data-markdown-inline-file-link]:first-child]:ml-0",
    );
    expect(cellHtml).toContain("[&amp;&gt;code:first-child]:ml-0");
    expect(cellHtml).toContain(
      "[&amp;&gt;[data-markdown-inline-file-link]:first-child]:ml-0",
    );

    const tableSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../ui/components/markdown/MarkdownTable.tsx",
      ),
      "utf8",
    );
    expect(tableSource).toContain("py-3.5 pr-12");
    expect(tableSource).toContain("[scrollbar-gutter:auto]");
    expect(tableSource).toContain("[&_th:first-child]:pl-5");
    expect(tableSource).toContain("[&_td:first-child]:pl-5");
    expect(tableSource).toContain("[&_th:last-child]:pr-5");
    expect(tableSource).toContain("[&_td:last-child]:pr-5");
  });
});

describe("shikiHighlighter", () => {
  test("normalizes common language aliases and highlights TypeScript and Mermaid in both themes", async () => {
    expect(normalizeCodeLanguage("TS")).toBe("typescript");
    expect(normalizeCodeLanguage("py")).toBe("python");
    expect(normalizeCodeLanguage("yml")).toBe("yaml");
    expect(normalizeCodeLanguage("rs")).toBe("rust");
    expect(normalizeCodeLanguage("sh")).toBe("bash");
    expect(normalizeCodeLanguage("shell")).toBe("bash");
    expect(normalizeCodeLanguage("zsh")).toBe("bash");
    expect(normalizeCodeLanguage("gfm")).toBe("markdown");
    expect(normalizeCodeLanguage("golang")).toBe("go");
    expect(normalizeCodeLanguage("htm")).toBe("html");
    expect(normalizeCodeLanguage("plaintext")).toBe("text");
    expect(normalizeCodeLanguage("txt")).toBe("text");
    expect(normalizeCodeLanguage("mermaid")).toBe("mermaid");
    expect(normalizeCodeLanguage("")).toBe("text");

    const light = await highlightCodeToTokens(
      "const count: number = 42;",
      "ts",
      "light",
    );
    const dark = await highlightCodeToTokens(
      "const count: number = 42;",
      "ts",
      "dark",
    );
    expect(light).not.toBeNull();
    expect(dark).not.toBeNull();
    expect(light?.lines).toHaveLength(1);
    expect(light?.lines[0]?.tokens.map((t) => t.content).join("")).toBe(
      "const count: number = 42;",
    );
    // Light and dark themes must produce distinct token colors for syntax tokens.
    expect(light?.lines[0]?.tokens[0]?.color).not.toBe(
      dark?.lines[0]?.tokens[0]?.color,
    );

    const mermaidTokens = await highlightCodeToTokens(
      "flowchart LR\n  A --> B",
      "mermaid",
      "dark",
    );
    expect(mermaidTokens?.lines.length).toBe(2);
  });

  test("enforces exact LRU cache upper bound and evicts oldest entry on overflow", () => {
    const cache = new LRUCache<string, HighlightedCodeResult>({
      max: MAX_SHIKI_CACHE_ENTRIES,
    });
    for (let i = 0; i < MAX_SHIKI_CACHE_ENTRIES; i += 1) {
      cache.set(`key-${i}`, {
        lines: [
          { lineNumber: 1, tokens: [{ offset: 0, content: `line-${i}` }] },
        ],
      });
    }
    expect(cache.size).toBe(MAX_SHIKI_CACHE_ENTRIES);

    // Touch key-0 so key-1 becomes the oldest eviction target.
    expect(cache.get("key-0")).toBeDefined();
    cache.set("key-overflow", {
      lines: [{ lineNumber: 1, tokens: [{ offset: 0, content: "overflow" }] }],
    });

    expect(cache.size).toBe(MAX_SHIKI_CACHE_ENTRIES);
    expect(cache.get("key-0")).toBeDefined();
    expect(cache.get("key-1")).toBeUndefined();
    expect(cache.get("key-overflow")).toBeDefined();
  });
});

// Renders MarkdownContent through React server markup inside TooltipProvider for end-to-end pipeline assertions.
function renderMarkdown(content: string, streaming = false): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(MarkdownContent, { content, streaming }),
    ),
  );
}

describe("MarkdownContent end-to-end rendering and security", () => {
  test("renders CJK prose, GFM table, KaTeX math, and preserves currency/env vars as plain text", async () => {
    await ensureMarkdownMathPluginLoaded();
    const sample = [
      "## 标题 Heading",
      "",
      "支持**中文混排**与 `inlineCode`，价格区间 $5-$10 与变量 $HOME 和 $PATH 以及 $HOME/$PATH 不会误判。",
      "",
      "行内公式 $E = mc^2$ 以及块级公式：",
      "",
      "$$",
      "\\sum_{i=1}^{n} i",
      "$$",
      "",
      "| 列 A | 列 B |",
      "| --- | --- |",
      "| 值 1 | 值 2 |",
    ].join("\n");

    const html = renderMarkdown(sample, false);
    expect(html).toContain("<h2");
    expect(html).toContain("text-lg");
    expect(html).toContain("text-base");
    expect(html).toContain("text-sm");
    expect(html).toContain("<strong");
    expect(html).toContain("中文混排</strong>");
    expect(html).toContain("<code");
    expect(html).toContain("inlineCode");
    expect(html).toContain("$5-$10");
    expect(html).toContain("$HOME");
    expect(html).toContain("$PATH");
    expect(html).toContain("$HOME/$PATH");
    expect(html).toContain("katex");
    expect(html).toContain("data-markdown-table");
    expect(html).toContain("值 1");
  });

  test("neutralizes raw HTML and javascript links, renders https images inline with no-referrer/lazy, and keeps http as cards", () => {
    const sample = [
      '<script>alert("xss")</script>',
      "",
      '<img src="https://evil.example/tracker.png" onerror="alert(1)">',
      "",
      '<iframe src="https://evil.example/frame"></iframe>',
      "",
      "[Bad JS](javascript:alert(1)) and [Bad File](file:///etc/passwd) and [Good](https://docs.example.com/safe)",
      "",
      "![Architecture Diagram](https://cdn.example.com/arch.png)",
      "",
      "![Plain HTTP Image](http://insecure.example.com/pic.png)",
    ].join("\n");

    const html = renderMarkdown(sample, false);
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<iframe");
    expect(html).not.toContain('src="https://evil.example/tracker.png"');
    expect(html).not.toContain("javascript:alert");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain(
      "&lt;img src=&quot;https://evil.example/tracker.png&quot;",
    );
    expect(html).toContain("data-markdown-blocked-link");
    expect(html).toContain('data-markdown-external-link=""');
    expect(html).toContain('href="https://docs.example.com/safe"');
    expect(html).toContain('src="https://cdn.example.com/arch.png"');
    expect(html).toContain('loading="lazy"');
    expect(html.toLowerCase()).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain('data-markdown-external-image=""');
    expect(html).toContain('data-image-host="insecure.example.com"');
    expect(html).toContain("Plain HTTP Image");

    // Verify ExternalHttpsImage wires `onError` to fall back to the external link card.
    const cardSource = readFileSync(
      resolve(
        import.meta.dir,
        "../../../ui/components/markdown/MarkdownExternalImageCard.tsx",
      ),
      "utf8",
    );
    expect(cardSource).toContain('referrerPolicy="no-referrer"');
    expect(cardSource).toContain('loading="lazy"');
    expect(cardSource).toContain("onError={() => setLoadFailed(true)}");
    expect(cardSource).toContain("loadFailed");
  });

  test("marks unclosed streaming code fences as incomplete, activates closed fences mid-stream, and renders Mermaid as a code block", () => {
    const streamingHtml = renderMarkdown("```ts\nconst pending = true;", true);
    expect(streamingHtml).toContain('data-markdown-code-block=""');
    expect(streamingHtml).toContain('data-language="typescript"');
    expect(streamingHtml).toContain('data-incomplete="true"');

    const closedMidStreamHtml = renderMarkdown(
      "```ts\nconst ready = true;\n```\n\nContinuing prose...",
      true,
    );
    expect(closedMidStreamHtml).toContain('data-language="typescript"');
    expect(closedMidStreamHtml).toContain('data-incomplete="false"');

    const closedHtml = renderMarkdown(
      "```mermaid\nflowchart TD\n  A --> B\n```",
      false,
    );
    expect(closedHtml).toContain('data-testid="markdown-mermaid-block"');
    expect(closedHtml).toContain("flowchart TD");
  });

  test("disables single-tilde strikethrough statically while preserving double-tilde strikethrough", () => {
    const html = renderMarkdown(
      "Latency is ~10ms to ~20ms, while ~~legacy~~ is removed.",
      false,
    );
    expect(html).toContain("~10ms to ~20ms");
    expect(html).toContain("<del>legacy</del>");
    expect(html).not.toContain("<del>10ms");
  });

  test("renders exact safe HTML whitelist (<details>, <summary>, <br>, <kbd>) while escaping non-whitelisted tags as visible text", () => {
    const safeSample = [
      "<details open>",
      "<summary>Release notes</summary>",
      "",
      "Press <kbd>Ctrl</kbd>+<kbd>K</kbd> to search.<br>Next line with <foo>kept</foo> and <T> generic.",
      "",
      "| Key | Action |",
      "| --- | --- |",
      "| <kbd>Esc</kbd> | Line 1<br/>Line 2 |",
      "",
      "</details>",
      "",
      "<details>",
      "<summary>Compact block</summary>",
      "Plain line<br>second line with <script>alert(1)</script> and <div>kept</div>",
      "</details>",
    ].join("\n");

    const safeHtml = renderMarkdown(safeSample, false);
    expect(safeHtml).toContain("<details");
    expect(safeHtml).toContain("open");
    expect(safeHtml).toContain("<summary");
    expect(safeHtml).toContain("Release notes</summary>");
    expect(safeHtml).toContain("<kbd");
    expect(safeHtml).toContain("pamu-kbd");
    expect(safeHtml).toContain(">Ctrl</kbd>");
    expect(safeHtml).toContain(">Esc</kbd>");
    expect(safeHtml).toContain("<br/>");
    // Non-whitelisted tags inside or outside <details> must remain visible escaped text, never silently stripped.
    expect(safeHtml).toContain("&lt;foo&gt;kept&lt;/foo&gt;");
    expect(safeHtml).toContain("&lt;T&gt;");
    expect(safeHtml).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(safeHtml).toContain("&lt;div&gt;kept&lt;/div&gt;");
    expect(safeHtml).not.toContain("<foo");
    expect(safeHtml).not.toContain("<script");
    expect(safeHtml).not.toContain("<div>kept</div>");

    // Whitelisted tags with disallowed attributes or invalid nesting must be escaped as visible text, not stripped or executed.
    const hostileSample = [
      '<details onclick="alert(1)"><summary>Bad</summary>body</details>',
      "",
      '<kbd onclick="alert(1)">X</kbd> and <br onload="alert(1)"> and <summary>Orphan</summary> and </details>',
      "",
      '<details style="position:fixed"><summary>Styled</summary>hi</details>',
    ].join("\n");
    const hostileHtml = renderMarkdown(hostileSample, false);
    expect(hostileHtml).not.toContain('onclick="');
    expect(hostileHtml).not.toContain('onload="');
    expect(hostileHtml).not.toContain("<details");
    expect(hostileHtml).not.toContain("<summary");
    expect(hostileHtml).not.toContain("<kbd");
    expect(hostileHtml).not.toContain("<br");
    expect(hostileHtml).toContain(
      "&lt;details onclick=&quot;alert(1)&quot;&gt;",
    );
    expect(hostileHtml).toContain("&lt;kbd onclick=&quot;alert(1)&quot;&gt;");
    expect(hostileHtml).toContain("&lt;br onload=&quot;alert(1)&quot;&gt;");
    expect(hostileHtml).toContain("&lt;summary&gt;Orphan&lt;/summary&gt;");
    expect(hostileHtml).toContain("&lt;/details&gt;");

    // HTML comments must be treated as opaque literal text so inner tags never activate or corrupt nesting.
    const commentSample = [
      "<!-- <details> -->",
      "",
      "<summary>Still orphan</summary>",
      "",
      "<br><!-- <details><kbd>Hidden</kbd> -->",
      "",
      "<details>",
      "<summary>Visible</summary>",
      "<!-- </details> <br> <kbd>InsideComment</kbd> -->",
      "Real body",
      "</details>",
      "",
      "<!-- <details><kbd>UnclosedComment</kbd>",
    ].join("\n");
    const commentHtml = renderMarkdown(commentSample, false);
    expect(commentHtml).toContain("&lt;!-- &lt;details&gt; --&gt;");
    expect(commentHtml).toContain(
      "&lt;summary&gt;Still orphan&lt;/summary&gt;",
    );
    expect(commentHtml).not.toContain(">Hidden</kbd>");
    expect(commentHtml).not.toContain(">InsideComment</kbd>");
    expect(commentHtml).not.toContain(">UnclosedComment</kbd>");
    expect(commentHtml).toContain("<summary");
    expect(commentHtml).toContain("Visible</summary>");
    expect(commentHtml).toContain("Real body");
    expect((commentHtml.match(/<details\b/g) ?? []).length).toBe(1);
  });
});

// Builds DomMatchCandidate entries for a list of rendered text blocks to test source-to-DOM alignment.
function buildDomCandidates(
  blocks: readonly string[],
  rawQuery: string,
): DomMatchCandidate[] {
  const needle = normalizeSearchNeedle(rawQuery);
  const candidates: DomMatchCandidate[] = [];
  for (const blockText of blocks) {
    for (const span of findCaseInsensitiveSpans(blockText, needle)) {
      candidates.push({
        blockText,
        startInBlock: span.start,
        endInBlock: span.end,
      });
    }
  }
  return candidates;
}

describe("markdownFindHighlight", () => {
  test("scans case-insensitive spans and maps matches across split text runs", () => {
    const needle = normalizeSearchNeedle("  Foo ");
    expect(findCaseInsensitiveSpans("foo FOO foobar", needle)).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
    expect(
      computeTextRunMatchRanges(["const ", "Foo", "Bar", " = foo;"], "foobar"),
    ).toEqual([{ startRun: 1, startOffset: 0, endRun: 2, endOffset: 3 }]);
  });

  test("detects non-rendered Markdown syntax spans in link URLs and code fence headers", () => {
    const linkSource = "See [docs](https://foo.com/guide) about foo";
    const urlStart = linkSource.indexOf("foo");
    const visibleStart = linkSource.lastIndexOf("foo");
    expect(
      isSpanInNonRenderedMarkdownSyntax(linkSource, urlStart, urlStart + 3),
    ).toBe(true);
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        linkSource,
        visibleStart,
        visibleStart + 3,
      ),
    ).toBe(false);

    const fenceSource = "```foo\nconst value = foo;\n```";
    const fenceTagStart = fenceSource.indexOf("foo");
    const codeBodyStart = fenceSource.lastIndexOf("foo");
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        fenceSource,
        fenceTagStart,
        fenceTagStart + 3,
      ),
    ).toBe(true);
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        fenceSource,
        codeBodyStart,
        codeBodyStart + 3,
      ),
    ).toBe(false);

    // Code containing `](...)` inside fenced code blocks or inline backticks is visible text, not a link URL.
    const fencedCallSource = "```ts\nconst out = handlers[k](foo);\n```";
    const fencedFooStart = fencedCallSource.indexOf("foo");
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        fencedCallSource,
        fencedFooStart,
        fencedFooStart + 3,
      ),
    ).toBe(false);

    const inlineCodeSource =
      "Call `handlers[k](foo)` and see `a](` before foo) or [docs](https://foo.com)";
    const inlineCodeFooStart = inlineCodeSource.indexOf("foo");
    const afterInlineOpenerFooStart = inlineCodeSource.indexOf(
      "foo",
      inlineCodeFooStart + 3,
    );
    const linkUrlFooStart = inlineCodeSource.lastIndexOf("foo");
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        inlineCodeSource,
        inlineCodeFooStart,
        inlineCodeFooStart + 3,
      ),
    ).toBe(false);
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        inlineCodeSource,
        afterInlineOpenerFooStart,
        afterInlineOpenerFooStart + 3,
      ),
    ).toBe(false);
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        inlineCodeSource,
        linkUrlFooStart,
        linkUrlFooStart + 3,
      ),
    ).toBe(true);

    // Single-line triple-backtick inline code is visible text, not a fenced block opener.
    const tripleBacktickInline = "```foo```";
    const tripleFooStart = tripleBacktickInline.indexOf("foo");
    expect(
      isSpanInNonRenderedMarkdownSyntax(
        tripleBacktickInline,
        tripleFooStart,
        tripleFooStart + 3,
      ),
    ).toBe(false);
  });

  test("aligns active DOM match when Markdown link URLs or fence headers inflate source match count", () => {
    const source = "See [foo](https://foo.com) and **foo**";
    const [firstSpan, urlSpan, boldSpan] = findCaseInsensitiveSpans(
      source,
      "foo",
    );
    if (!firstSpan || !urlSpan || !boldSpan) {
      throw new Error("expected 3 source spans");
    }

    const domCandidates = buildDomCandidates(["See foo and foo"], "foo");
    expect(domCandidates).toHaveLength(2);

    // Match 0 is visible link label `[foo]` -> maps to DOM candidate 0.
    expect(
      resolveActiveDomMatchIndex(domCandidates, {
        occurrenceInTarget: 0,
        totalSourceMatchesInTarget: 3,
        sourceContext: {
          text: source,
          start: firstSpan.start,
          end: firstSpan.end,
        },
      }),
    ).toBe(0);

    // Match 1 is inside non-rendered URL `https://foo.com` -> returns -1 so fallback ring shows instead of wrong highlight.
    expect(
      resolveActiveDomMatchIndex(domCandidates, {
        occurrenceInTarget: 1,
        totalSourceMatchesInTarget: 3,
        sourceContext: {
          text: source,
          start: urlSpan.start,
          end: urlSpan.end,
        },
      }),
    ).toBe(-1);

    // Match 2 is visible `**foo**` -> maps to DOM candidate 1 even though raw ordinal is 2.
    expect(
      resolveActiveDomMatchIndex(domCandidates, {
        occurrenceInTarget: 2,
        totalSourceMatchesInTarget: 3,
        sourceContext: {
          text: source,
          start: boldSpan.start,
          end: boldSpan.end,
        },
      }),
    ).toBe(1);
  });

  test("disambiguates repeated identical blocks after a syntax-only match", () => {
    const source = "Link [x](https://foo.com)\n\nfoo\n\nfoo";
    const [, firstVisibleSpan, secondVisibleSpan] = findCaseInsensitiveSpans(
      source,
      "foo",
    );
    if (!firstVisibleSpan || !secondVisibleSpan) {
      throw new Error("expected 3 source spans");
    }

    const domCandidates = buildDomCandidates(["Link x", "foo", "foo"], "foo");
    expect(domCandidates).toHaveLength(2);

    expect(
      resolveActiveDomMatchIndex(domCandidates, {
        occurrenceInTarget: 1,
        totalSourceMatchesInTarget: 3,
        sourceContext: {
          text: source,
          start: firstVisibleSpan.start,
          end: firstVisibleSpan.end,
        },
      }),
    ).toBe(0);

    expect(
      resolveActiveDomMatchIndex(domCandidates, {
        occurrenceInTarget: 2,
        totalSourceMatchesInTarget: 3,
        sourceContext: {
          text: source,
          start: secondVisibleSpan.start,
          end: secondVisibleSpan.end,
        },
      }),
    ).toBe(1);
  });
});

describe("markdownMath CommonMark fences and Shiki exact cache keys", () => {
  test("follows CommonMark rules for backtick info strings, fence headers, non-whitespace closers, and nested backtick runs", () => {
    // 1. Line starting with ```...``` containing backticks in the rest is inline code, NOT a fence.
    const inlineTriple = "```$HOME $PATH``` and costs $5-$10 total.";
    expect(normalizeSingleDollarMath(inlineTriple)).toBe(
      "```$HOME $PATH``` and costs \\$5-$10 total.",
    );

    // 2. Opening fence lines with $ syntax are not normalized, and fences require matching markers with whitespace-only closers.
    const fencedWithBadCloser = [
      "```ts $HOME $PATH",
      "const a = $HOME;",
      "~~~   ",
      "``` still-in-backtick-block",
      "const b = $PATH;",
      "```   ",
      "Price is $5-$10.",
    ].join("\n");
    expect(normalizeSingleDollarMath(fencedWithBadCloser)).toBe(
      [
        "```ts $HOME $PATH",
        "const a = $HOME;",
        "~~~   ",
        "``` still-in-backtick-block",
        "const b = $PATH;",
        "```   ",
        "Price is \\$5-$10.",
      ].join("\n"),
    );

    const tildeBlock = [
      "~~~md",
      "~~~ end",
      "$HOME $PATH",
      "~~~   ",
      "Range $5-$10",
    ].join("\n");
    expect(normalizeSingleDollarMath(tildeBlock)).toBe(
      ["~~~md", "~~~ end", "$HOME $PATH", "~~~   ", "Range \\$5-$10"].join(
        "\n",
      ),
    );

    // 3. Exact-length backtick spans protect inner longer/shorter backtick runs and ignore unmatched openers.
    expect(normalizeSingleDollarMath("`a ``$HOME $PATH`` b` and $5-$10")).toBe(
      "`a ``$HOME $PATH`` b` and \\$5-$10",
    );
    expect(normalizeSingleDollarMath("`unclosed ``$HOME $PATH`` $5-$10")).toBe(
      "`unclosed ``$HOME $PATH`` \\$5-$10",
    );
  });

  test("shikiHighlighter stores distinct snippets of equal length under collision-free exact keys", async () => {
    const first = await highlightCodeToTokens("const aaa = 1;", "ts", "dark");
    const second = await highlightCodeToTokens("const bbb = 2;", "ts", "dark");
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(
      getCachedCodeTokens("const aaa = 1;", "ts", "dark")
        ?.lines[0]?.tokens.map((token) => token.content)
        .join(""),
    ).toBe("const aaa = 1;");
    expect(
      getCachedCodeTokens("const bbb = 2;", "ts", "dark")
        ?.lines[0]?.tokens.map((token) => token.content)
        .join(""),
    ).toBe("const bbb = 2;");
  });
});
