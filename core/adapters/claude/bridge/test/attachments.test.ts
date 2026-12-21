/**
 * Unit tests for Claude bridge attachment formatting and accurate `pdf-lib` page counting,
 * including PDF 1.5+ compressed object streams and session page budget enforcement.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument } from "pdf-lib";
import {
  buildClaudeUserContent,
  CLAUDE_MAX_SESSION_PDF_PAGES,
  countPdfPages,
  readBoundedRegularFile,
} from "../src/attachments";

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pamu-claude-pdf-"));
  tempDirs.push(dir);
  return dir;
}

// Synthesizes a valid PDF buffer with `pageCount` pages using PDF 1.5+ compressed object streams.
async function buildCompressedStreamPdf(pageCount: number): Promise<Buffer> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i += 1) {
    doc.addPage();
  }
  const bytes = await doc.save({ useObjectStreams: true });
  return Buffer.from(bytes);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Claude bridge pdf-lib attachment handling", () => {
  test("counts pages accurately in compressed object-stream PDFs and returns 0 on invalid bytes", async () => {
    const onePage = await buildCompressedStreamPdf(1);
    const fivePages = await buildCompressedStreamPdf(5);
    const overBudgetPages = await buildCompressedStreamPdf(
      CLAUDE_MAX_SESSION_PDF_PAGES + 1,
    );

    // Compressed object-stream PDFs must be counted accurately rather than falling back to 1.
    expect(await countPdfPages(onePage)).toBe(1);
    expect(await countPdfPages(fivePages)).toBe(5);
    expect(await countPdfPages(overBudgetPages)).toBe(
      CLAUDE_MAX_SESSION_PDF_PAGES + 1,
    );
    expect(await countPdfPages(Buffer.from("not a pdf", "utf8"))).toBe(0);
    expect(await countPdfPages(Buffer.alloc(0))).toBe(0);
  });

  test("enforces session PDF page budget and degrades overflowing compressed PDFs to path reference", async () => {
    const dir = makeTempDir();
    const fitPath = join(dir, "fit.pdf");
    const overPath = join(dir, "over.pdf");
    const fitBytes = await buildCompressedStreamPdf(40);
    const overBytes = await buildCompressedStreamPdf(70);
    writeFileSync(fitPath, fitBytes);
    writeFileSync(overPath, overBytes);

    const budget = { usedBytes: 0, usedPages: 0 };
    const content = await buildClaudeUserContent(
      {
        prompt: "Review attached PDFs",
        attachments: [
          {
            id: "pdf-1",
            fileName: "fit.pdf",
            mimeType: "application/pdf",
            sizeBytes: fitBytes.length,
            source: "picker",
            delivery: "inline_pdf",
            claimedPath: fitPath,
            thumbnailDataUrl: null,
          },
          {
            id: "pdf-2",
            fileName: "over.pdf",
            mimeType: "application/pdf",
            sizeBytes: overBytes.length,
            source: "picker",
            delivery: "inline_pdf",
            claimedPath: overPath,
            thumbnailDataUrl: null,
          },
        ],
        references: [],
        permissionMode: "ask",
        modelId: null,
        reasoningEffort: null,
      },
      budget,
    );

    expect(Array.isArray(content)).toBe(true);
    if (!Array.isArray(content))
      throw new Error("Expected content block array");
    const docBlocks = content.filter((block) => block.type === "document");
    expect(docBlocks).toHaveLength(1);
    expect(budget.usedPages).toBe(40);
    expect(budget.usedBytes).toBe(fitBytes.length);

    const textBlock = content.find((block) => block.type === "text");
    expect(textBlock && "text" in textBlock ? textBlock.text : "").toContain(
      "over.pdf (application/pdf",
    );
    expect(textBlock && "text" in textBlock ? textBlock.text : "").toContain(
      "(path reference)",
    );
  });

  test("readBoundedRegularFile enforces exact cap, rejects limit + 1, and rejects directories", async () => {
    const dir = makeTempDir();
    const exactPath = join(dir, "exact.bin");
    const overPath = join(dir, "over.bin");
    writeFileSync(exactPath, Buffer.alloc(64, 0x61));
    writeFileSync(overPath, Buffer.alloc(65, 0x62));

    const exact = await readBoundedRegularFile(exactPath, 64);
    expect(exact.ok).toBe(true);
    if (exact.ok) expect(exact.bytes.length).toBe(64);
    expect(await readBoundedRegularFile(overPath, 64)).toEqual({
      ok: false,
      reason: "too_large",
    });
    expect(await readBoundedRegularFile(dir, 64)).toEqual({
      ok: false,
      reason: "not_file",
    });
  });
});
