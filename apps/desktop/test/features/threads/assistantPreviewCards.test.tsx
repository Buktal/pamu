/**
 * Unit and SSR tests for assistant deliverable preview card extraction and rendering.
 * Verifies CJK-safe localhost URL detection, host-continuation rejection, fenced-code ignoring,
 * bare filename resolution against checkpoint changes, traversal blocking, and candidate bounds.
 */
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  AssistantPreviewCards,
  createPreviewValidationCache,
  extractPreviewCardCandidates,
  MAX_PREVIEW_CARD_CANDIDATES,
  MAX_PREVIEW_VALIDATION_CACHE,
  MAX_VISIBLE_PREVIEW_CARDS,
  mergeValidatedPreviewCards,
} from "@/features/threads/preview-cards";
import i18n from "@/i18n";

describe("extractPreviewCardCandidates", () => {
  test("extracts deliverable workspace files and CJK-bounded localhost URLs while skipping code blocks and fake hosts", () => {
    const markdown = [
      "已生成 `demo.html`，也可以访问 http://localhost:5173/app，或者查看 [报告](docs/report.pdf)。",
      "忽略非本地域名 http://localhost.example.com/fake 和路径穿越 `../secret.pdf`。",
      "```md",
      "忽略代码块内的 [ignored](ignored.html) 与 http://localhost:9999/nope",
      "```",
      "同时附带演示文稿 `deck.pptx`、表格 `data.xlsx`、视频 `clip.mp4`、音频 `voice.wav`。",
    ].join("\n");

    const candidates = extractPreviewCardCandidates(markdown, [
      "dist/demo.html",
      "src/app.ts",
    ]);
    const keys = candidates.map((item) => item.key);

    expect(keys).toContain("file:dist/demo.html");
    expect(keys).toContain("file:docs/report.pdf");
    expect(keys).toContain("file:deck.pptx");
    expect(keys).toContain("file:data.xlsx");
    expect(keys).toContain("file:clip.mp4");
    expect(keys).toContain("file:voice.wav");
    expect(keys).toContain("url:http://localhost:5173/app");
    expect(keys.some((k) => k.includes("localhost.example.com"))).toBe(false);
    expect(keys.some((k) => k.includes("secret.pdf"))).toBe(false);
    expect(keys.some((k) => k.includes("ignored.html"))).toBe(false);
    expect(keys.some((k) => k.includes("9999"))).toBe(false);
  });

  test("caps extracted candidates at MAX_PREVIEW_CARD_CANDIDATES", () => {
    const lines = Array.from(
      { length: 25 },
      (_, idx) => `输出文件 \`out/page-${idx}.html\``,
    );
    const candidates = extractPreviewCardCandidates(lines.join("\n"));
    expect(candidates).toHaveLength(MAX_PREVIEW_CARD_CANDIDATES);
  });

  test("resolves Windows absolute deliverable paths inside the active execution root", () => {
    const candidates = extractPreviewCardCandidates(
      "已生成 `D:\\Temp\\pelican-bicycle.html`，直接用浏览器打开即可。",
      [],
      "D:\\Temp",
    );
    expect(candidates.map((item) => item.key)).toContain(
      "file:pelican-bicycle.html",
    );
  });

  test("keeps sentence-ending localhost URLs while still rejecting host continuations", () => {
    const candidates = extractPreviewCardCandidates(
      "Open http://localhost:3000. Ignore http://localhost.example.com/fake and http://localhost.",
    );
    const keys = candidates.map((item) => item.key);
    expect(keys).toContain("url:http://localhost:3000/");
    expect(keys).toContain("url:http://localhost/");
    expect(keys.some((k) => k.includes("localhost.example.com"))).toBe(false);
  });
});

describe("AssistantPreviewCards SSR", () => {
  test("renders flat localhost deliverable card with OpenSplitButton trigger", async () => {
    await i18n.changeLanguage("zh-CN");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(AssistantPreviewCards, {
          markdown: "开发服务已启动：http://127.0.0.1:4173/preview",
          enabled: true,
        }),
      ),
    );
    expect(html).toContain('data-testid="assistant-preview-cards"');
    expect(html).toContain('data-testid="assistant-preview-card-localhost"');
    expect(html).toContain('data-testid="assistant-preview-card-open"');
    expect(html).toContain("127.0.0.1:4173/preview");
    expect(html).toContain("本地服务");
  });
});

describe("preview-card canonical deduplication and bounds", () => {
  test("deduplicates canonical paths and caps visible cards at MAX_VISIBLE_PREVIEW_CARDS", () => {
    const fileCandidates = Array.from({ length: 12 }, (_, idx) => ({
      kind: "html" as const,
      key: `file:cand-${idx}.html`,
      relativePath: idx < 2 ? "dist/demo.html" : `dist/page-${idx}.html`,
      title: idx < 2 ? "demo.html" : `page-${idx}.html`,
      label: null,
    }));
    const results = fileCandidates.map((item, idx) => ({
      valid: true,
      kind: "file" as const,
      relativePath: idx < 2 ? "dist/demo.html" : item.relativePath,
    }));
    const merged = mergeValidatedPreviewCards(fileCandidates, results, []);
    expect(merged).toHaveLength(MAX_VISIBLE_PREVIEW_CARDS);
    expect(
      merged.filter((item) => item.key === "file:dist/demo.html"),
    ).toHaveLength(1);

    const exactEight = mergeValidatedPreviewCards(
      fileCandidates.slice(1, 9),
      results.slice(1, 9),
      [],
    );
    expect(exactEight).toHaveLength(MAX_VISIBLE_PREVIEW_CARDS);
  });

  test("caps validation LRU cache at MAX_PREVIEW_VALIDATION_CACHE and evicts LRU entry", () => {
    const cache = createPreviewValidationCache();
    for (let idx = 0; idx < MAX_PREVIEW_VALIDATION_CACHE; idx += 1) {
      cache.set(`key-${idx}`, []);
    }
    expect(cache.size).toBe(MAX_PREVIEW_VALIDATION_CACHE);
    // Touch key-0 so key-1 becomes the least-recently-used entry.
    expect(cache.get("key-0")).toEqual([]);
    cache.set("key-overflow", []);
    expect(cache.size).toBe(MAX_PREVIEW_VALIDATION_CACHE);
    expect(cache.get("key-0")).toEqual([]);
    expect(cache.get("key-1")).toBeUndefined();
    expect(cache.get("key-overflow")).toEqual([]);
  });
});
