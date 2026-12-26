/**
 * Unit and SSR component tests for read-only document preview helpers, PPTX hit-testing
 * (including merged cells and grouped text), `sourceKind: "pptx"` quote validation and
 * Home-to-Thread failure handoff, preview routing, and clickable document attachment chips.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_PPTX_ELEMENT_COMMENT_CHARS,
  WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  cloneBytesForWorker,
  computeContainerFitScale,
  decodeBase64ToBytes,
  detectDocumentPreviewKind,
  sanitizeDocumentExternalHref,
} from "@/components/document-preview/documentPreviewModel";
import {
  buildPresentationSlideElements,
  hitTestPresentationElement,
  summarizeSlideText,
} from "@/components/document-preview/pptxPreviewEngine";
import { resolveNextVisibleSheetTab } from "@/components/document-preview/XlsxDocumentViewer";
import { TooltipProvider } from "@/components/Overlays";
import { AttachmentStrip } from "@/features/threads/composer-attachments/AttachmentStrip";
import { HOME_ATTACHMENT_SCOPE } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { TurnAttachmentsList } from "@/features/threads/composer-attachments/TurnAttachmentsList";
import {
  SelectionQuotesStrip,
  SentSelectionQuotesList,
} from "@/features/threads/selection-quotes";
import { handoffFailedHomeSubmission } from "@/features/threads/submission";
import { classifyWorkspaceFilePreview } from "@/features/workspace/file-preview/filePreviewModel";
import {
  appendBoundedSelectionQuote,
  parsePromptSelectionQuotes,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";
import { useDraftStore, useSelectionQuoteStore } from "@/state";

beforeEach(() => {
  resetAppStateForTests();
});

function buildFixtureNodes() {
  return [
    {
      id: "shape-1",
      name: "Title",
      nodeType: "shape" as const,
      position: { x: 20, y: 10 },
      size: { w: 400, h: 60 },
      rotation: 0,
      flipH: false,
      flipV: false,
      adjustments: new Map<string, number>(),
      textBody: {
        paragraphs: [{ runs: [{ text: "Q4 Architecture" }], level: 0 }],
      },
    },
    {
      id: "table-1",
      name: "Metrics",
      nodeType: "table" as const,
      position: { x: 20, y: 100 },
      size: { w: 400, h: 200 },
      rotation: 0,
      flipH: false,
      flipV: false,
      columns: [100, 100, 200],
      rows: [
        {
          height: 100,
          cells: [
            {
              gridSpan: 1,
              rowSpan: 1,
              hMerge: false,
              vMerge: false,
              textBody: {
                paragraphs: [{ runs: [{ text: "Latency" }], level: 0 }],
              },
            },
            {
              gridSpan: 1,
              rowSpan: 1,
              hMerge: false,
              vMerge: false,
              textBody: {
                paragraphs: [{ runs: [{ text: "p50" }], level: 0 }],
              },
            },
            {
              gridSpan: 1,
              rowSpan: 1,
              hMerge: false,
              vMerge: false,
              textBody: {
                paragraphs: [{ runs: [{ text: "12ms" }], level: 0 }],
              },
            },
          ],
        },
        {
          height: 100,
          cells: [
            {
              gridSpan: 2,
              rowSpan: 1,
              hMerge: false,
              vMerge: false,
              textBody: {
                paragraphs: [{ runs: [{ text: "Summary" }], level: 0 }],
              },
            },
            {
              gridSpan: 1,
              rowSpan: 1,
              hMerge: true,
              vMerge: false,
            },
            {
              gridSpan: 1,
              rowSpan: 1,
              hMerge: false,
              vMerge: false,
              textBody: {
                paragraphs: [{ runs: [{ text: "Pass" }], level: 0 }],
              },
            },
          ],
        },
      ],
    },
    {
      id: "group-1",
      name: "CalloutGroup",
      nodeType: "group" as const,
      position: { x: 440, y: 100 },
      size: { w: 200, h: 120 },
      rotation: 0,
      flipH: false,
      flipV: false,
      childOffset: { x: 0, y: 0 },
      childExtent: { w: 200, h: 120 },
      children: [],
    },
  ];
}

describe("documentPreviewModel", () => {
  test("detects supported Office and PDF formats by MIME type or extension", () => {
    expect(detectDocumentPreviewKind("spec.pdf", "application/pdf")).toBe(
      "pdf",
    );
    expect(detectDocumentPreviewKind("brief.docx")).toBe("docx");
    expect(detectDocumentPreviewKind("metrics.xlsx")).toBe("xlsx");
    expect(detectDocumentPreviewKind("legacy.xls")).toBe("xlsx");
    expect(detectDocumentPreviewKind("macro.xlsm")).toBe("xlsx");
    expect(detectDocumentPreviewKind("deck.pptx")).toBe("pptx");
    expect(detectDocumentPreviewKind("archive.zip", "application/zip")).toBe(
      null,
    );
    expect(
      detectDocumentPreviewKind(
        "renamed.bin",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      ),
    ).toBe("pptx");
  });

  test("decodes raw and data-URL base64 payloads into isolated worker buffers", () => {
    const raw = decodeBase64ToBytes("SGVsbG8=");
    const dataUrl = decodeBase64ToBytes("data:application/pdf;base64,SGVsbG8=");
    expect(Array.from(raw)).toEqual([72, 101, 108, 108, 111]);
    expect(Array.from(dataUrl)).toEqual([72, 101, 108, 108, 111]);

    const cloned = cloneBytesForWorker(raw);
    cloned[0] = 0;
    expect(raw[0]).toBe(72);
  });

  test("allows only safe external document link schemes and bounds fit scale", () => {
    expect(sanitizeDocumentExternalHref("https://example.com/docs")).toBe(
      "https://example.com/docs",
    );
    expect(sanitizeDocumentExternalHref("mailto:dev@example.com")).toBe(
      "mailto:dev@example.com",
    );
    expect(sanitizeDocumentExternalHref("javascript:alert(1)")).toBe(null);
    expect(sanitizeDocumentExternalHref("data:text/html,hi")).toBe(null);
    expect(sanitizeDocumentExternalHref("#section-1")).toBe(null);
    expect(computeContainerFitScale(540, 1000, 40, 0.25, 2)).toBeCloseTo(0.5);
    expect(computeContainerFitScale(0, 1000)).toBe(1);
  });
});

describe("pptxPreviewEngine", () => {
  test("handles merged cells without column drift and includes grouped text shapes", () => {
    const nodes = buildFixtureNodes();
    const elements = buildPresentationSlideElements(
      { index: 1, slidePath: "ppt/slides/slide2.xml", nodes },
      1,
      [
        {
          slideIndex: 1,
          nodeId: "nested-1",
          nodePath: "slides/1/nodes/group-1/children/nested-1",
          text: "Grouped line 1",
          bounds: { x: 450, y: 110, w: 120, h: 30 },
        },
        {
          slideIndex: 1,
          nodeId: "nested-1",
          nodePath: "slides/1/nodes/group-1/children/nested-1",
          text: "Grouped line 2",
          bounds: { x: 450, y: 140, w: 140, h: 30 },
        },
      ],
    );

    const topRightCell = hitTestPresentationElement(elements, 260, 120);
    expect(topRightCell?.nodeType).toBe("table-cell");
    expect(topRightCell?.text).toBe("12ms");

    const passCell = hitTestPresentationElement(elements, 260, 220);
    expect(passCell?.nodeType).toBe("table-cell");
    expect(passCell?.text).toBe("Pass");
    expect(passCell?.bounds.x).toBe(220);

    const groupedHit = hitTestPresentationElement(elements, 500, 145);
    expect(groupedHit?.nodeType).toBe("shape");
    expect(groupedHit?.nodeId).toBe("nested-1");
    expect(groupedHit?.text).toBe("Grouped line 1\nGrouped line 2");
    expect(groupedHit?.bounds).toEqual({
      x: 450,
      y: 110,
      width: 140,
      height: 60,
    });

    const summary = summarizeSlideText(elements, "Slide 2");
    expect(summary).toContain("Q4 Architecture");
    expect(summary).toContain("12ms");
    expect(summary).toContain("Grouped line 2");

    // Table advances z-index by 2, so the following group must outrank the table frame and cells.
    const tableElement = elements.find((item) => item.nodeType === "table");
    expect(
      groupedHit && tableElement
        ? groupedHit.zIndex > tableElement.zIndex
        : false,
    ).toBe(true);
  });

  test("resolves XLSX keyboard tab navigation using underlying sheet indices when hidden sheets exist", () => {
    const visibleTabs = [{ index: 0 }, { index: 2 }, { index: 4 }];
    expect(resolveNextVisibleSheetTab("ArrowRight", 0, visibleTabs)).toEqual({
      position: 1,
      tabIndex: 2,
    });
    expect(resolveNextVisibleSheetTab("ArrowLeft", 0, visibleTabs)).toEqual({
      position: 2,
      tabIndex: 4,
    });
    expect(resolveNextVisibleSheetTab("Home", 2, visibleTabs)).toEqual({
      position: 0,
      tabIndex: 0,
    });
    expect(resolveNextVisibleSheetTab("End", 0, visibleTabs)).toEqual({
      position: 2,
      tabIndex: 4,
    });
  });
});

describe("PPTX selection quotes, failure handoff, and file preview routing", () => {
  test("serializes, parses, validates, deduplicates PPTX quotes, and hands off failed Home drafts cleanly", () => {
    const first = {
      id: "q-1",
      text: "12ms",
      sourceKind: "pptx" as const,
      path: "decks/review.pptx",
      pptxElement: {
        slideNumber: 2,
        slidePart: "ppt/slides/slide2.xml",
        nodeId: "table-1",
        nodeName: "Metrics",
        nodeType: "table-cell" as const,
        rowIndex: 0,
        cellIndex: 2,
        bounds: { x: 220, y: 100, width: 200, height: 100 },
        comment: "Verify p99 baseline",
      },
    };
    const appended = appendBoundedSelectionQuote([], first);
    expect(appended.ok).toBe(true);
    if (!appended.ok) return;

    const updated = appendBoundedSelectionQuote(appended.quotes, {
      ...first,
      id: "q-2",
      pptxElement: { ...first.pptxElement, comment: "Updated note" },
    });
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.duplicate).toBe(true);
    expect(updated.quotes).toHaveLength(1);
    expect(updated.quotes[0]?.id).toBe("q-1");
    expect(updated.quotes[0]?.pptxElement?.comment).toBe("Updated note");

    const wire = serializePromptWithQuotes("Please refine", updated.quotes);
    const parsed = parsePromptSelectionQuotes(wire);
    expect(parsed.visiblePrompt).toBe("Please refine");
    expect(parsed.quotes).toHaveLength(1);
    expect(parsed.quotes[0]?.pptxElement?.comment).toBe("Updated note");

    const overlong = serializePromptWithQuotes("Hi", [
      {
        ...first,
        pptxElement: {
          ...first.pptxElement,
          comment: "a".repeat(MAX_PPTX_ELEMENT_COMMENT_CHARS + 1),
        },
      },
    ]);
    expect(parsePromptSelectionQuotes(overlong).quotes).toEqual([]);

    useSelectionQuoteStore.getState().appendQuote(HOME_ATTACHMENT_SCOPE, first);
    handoffFailedHomeSubmission({
      threadId: "thread-handoff",
      submission: { turnId: "turn-1", prompt: wire },
      richDraft: null,
      hasAttachments: false,
      errorMessage: "network error",
    });
    expect(
      useSelectionQuoteStore.getState().quotesByScope[HOME_ATTACHMENT_SCOPE],
    ).toBeUndefined();
    expect(
      useSelectionQuoteStore.getState().quotesByScope["thread-handoff"],
    ).toHaveLength(1);
    expect(useDraftStore.getState().threadDrafts["thread-handoff"]).toBe(
      "Please refine",
    );

    const stripHtml = renderToStaticMarkup(
      <TooltipProvider>
        <SelectionQuotesStrip quotes={updated.quotes} onRemove={() => {}} />
      </TooltipProvider>,
    );
    expect(stripHtml).toContain("Updated note");

    const sentHtml = renderToStaticMarkup(
      <TooltipProvider>
        <SentSelectionQuotesList quotes={parsed.quotes} />
      </TooltipProvider>,
    );
    expect(sentHtml).toContain("sent-selection-quote-chip");
  });

  test("classifies document and too_large_document previews and renders clickable attachment chips", () => {
    const docPreview = classifyWorkspaceFilePreview({
      kind: "document",
      relativePath: "docs/spec.pdf",
      documentKind: "pdf",
      mimeType: "application/pdf",
      byteLength: 1024,
      dataBase64: "JVBERi0=",
    });
    expect(docPreview.kind).toBe("document");
    if (docPreview.kind === "document") {
      expect(docPreview.documentKind).toBe("pdf");
    }

    const oversized = classifyWorkspaceFilePreview({
      kind: "too_large_document",
      relativePath: "docs/huge.pptx",
      documentKind: "pptx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      byteLength: WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES + 1,
      limitBytes: WORKSPACE_DOCUMENT_PREVIEW_MAX_BYTES,
    });
    expect(oversized.kind).toBe("too_large_document");

    const stripHtml = renderToStaticMarkup(
      <TooltipProvider>
        <AttachmentStrip
          items={[
            {
              id: "att-1",
              stagedId: "staged-1",
              fileName: "report.pdf",
              mimeType: "application/pdf",
              sizeBytes: 2048,
              source: "picker",
              status: "ready",
              error: null,
              thumbnailDataUrl: null,
              retryInput: {
                kind: "localFile",
                path: "/workspace/pamu/report.pdf",
                source: "picker",
              },
              order: 1,
            },
          ]}
          scopeError={null}
          providerWarnings={[]}
          providerLabel="Claude"
          onRemove={() => {}}
          onRetry={() => {}}
          onDismissError={() => {}}
        />
      </TooltipProvider>,
    );
    expect(stripHtml).toContain('data-testid="attachment-preview-att-1"');

    const turnHtml = renderToStaticMarkup(
      <TurnAttachmentsList
        threadId="thread-1"
        attachments={[
          {
            id: "claimed-doc-1",
            fileName: "slides.pptx",
            mimeType:
              "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            sizeBytes: 4096,
            source: "picker",
            delivery: "path_reference",
            claimedPath: null,
            thumbnailDataUrl: null,
          },
        ]}
      />,
    );
    expect(turnHtml).toContain('data-testid="turn-attachment-claimed-doc-1"');
    expect(turnHtml).toContain("<button");
  });
});
