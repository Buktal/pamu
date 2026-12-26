/**
 * Adapter around `@aiden0z/pptx-renderer/browser` providing lazy presentation parsing,
 * slide element hit-test geometry extraction (including table cells), and bounded text excerpts.
 */
import {
  buildPresentation,
  buildTextIndex,
  type ChartNodeData,
  type GroupNodeData,
  materializeSlideNodes,
  type PicNodeData,
  type PresentationData,
  parseZipLazyMedia,
  RECOMMENDED_ZIP_LIMITS,
  renderSlide,
  type ShapeNodeData,
  type SlideData,
  type SlideHandle,
  type TableNodeData,
  type TextBody,
  type TextIndexEntry,
} from "@aiden0z/pptx-renderer/browser";
import { MAX_SELECTION_QUOTE_CHARS } from "@pamu/contracts";
import type { PptxElementQuoteMeta } from "@/lib/selection-quotes";
import { cloneBytesToArrayBuffer } from "./documentPreviewModel";

type SlideNodeInput =
  | Omit<ShapeNodeData, "source">
  | Omit<PicNodeData, "source">
  | Omit<TableNodeData, "source">
  | Omit<GroupNodeData, "source">
  | Omit<ChartNodeData, "source">;

export type PptxElementNodeType = PptxElementQuoteMeta["nodeType"];

export interface PptxElementBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PptxSlideElement {
  key: string;
  slideIndex: number;
  slideNumber: number;
  slidePart: string;
  nodeId: string;
  nodeName: string;
  nodeType: PptxElementNodeType;
  rowIndex?: number;
  cellIndex?: number;
  text: string;
  bounds: PptxElementBounds;
  zIndex: number;
}

// Extracts trimmed plain text from a PPTX `TextBody`.
function extractTextBody(textBody: TextBody | undefined): string {
  if (!textBody) return "";
  const lines: string[] = [];
  for (const paragraph of textBody.paragraphs) {
    const line = paragraph.runs
      .map((run) => run.text)
      .join("")
      .trim();
    if (line) lines.push(line);
  }
  return lines.join("\n").trim();
}

// Clamps extracted text to the shared selection quote character limit.
function clampExcerpt(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_SELECTION_QUOTE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_SELECTION_QUOTE_CHARS - 1)}…`;
}

export type PptxGroupTextEntryInput = Pick<
  TextIndexEntry,
  "slideIndex" | "nodeId" | "nodePath" | "text" | "bounds"
>;

// Sums non-negative span extents across a numeric slice.
function sumExtents(values: readonly number[]): number {
  return values.reduce((total, value) => total + Math.max(0, value), 0);
}

// Maps table grid columns/rows into slide-space cell overlays while honoring gridSpan and merge continuations.
function collectTableCellElements(
  table: Omit<TableNodeData, "source">,
  slideIndex: number,
  slideNumber: number,
  slidePart: string,
  baseZ: number,
): PptxSlideElement[] {
  const totalColWidth = sumExtents(table.columns);
  const totalRowHeight = sumExtents(table.rows.map((r) => r.height));
  if (totalColWidth <= 0 || totalRowHeight <= 0) return [];

  const scaleX = table.size.w / totalColWidth;
  const scaleY = table.size.h / totalRowHeight;
  const columnOffsets = table.columns.map((_, idx) =>
    sumExtents(table.columns.slice(0, idx)),
  );
  const rowOffsets = table.rows.map((_, idx) =>
    sumExtents(table.rows.slice(0, idx).map((row) => row.height)),
  );
  const elements: PptxSlideElement[] = [];

  for (let rowIndex = 0; rowIndex < table.rows.length; rowIndex += 1) {
    const row = table.rows[rowIndex];
    if (!row) continue;
    let columnIndex = 0;
    for (let cellIndex = 0; cellIndex < row.cells.length; cellIndex += 1) {
      const cell = row.cells[cellIndex];
      if (!cell) continue;
      const gridSpan = Math.max(1, cell.gridSpan || 1);
      if (cell.hMerge || cell.vMerge) {
        if (cell.vMerge && !cell.hMerge) columnIndex += gridSpan;
        continue;
      }
      const startCol = columnIndex;
      columnIndex += gridSpan;
      const rowSpan = Math.max(1, cell.rowSpan || 1);
      const cellWidth = sumExtents(
        table.columns.slice(startCol, startCol + gridSpan),
      );
      const cellHeight = sumExtents(
        table.rows.slice(rowIndex, rowIndex + rowSpan).map((r) => r.height),
      );
      elements.push({
        key: `${slidePart}:${table.id}:r${rowIndex}:c${cellIndex}`,
        slideIndex,
        slideNumber,
        slidePart,
        nodeId: table.id,
        nodeName: table.name || "Table",
        nodeType: "table-cell",
        rowIndex,
        cellIndex,
        text: extractTextBody(cell.textBody),
        bounds: {
          x: table.position.x + (columnOffsets[startCol] ?? 0) * scaleX,
          y: table.position.y + (rowOffsets[rowIndex] ?? 0) * scaleY,
          width: Math.max(0, cellWidth * scaleX),
          height: Math.max(0, cellHeight * scaleY),
        },
        zIndex: baseZ + 1,
      });
    }
  }
  return elements;
}

// Converts one materialized `SlideNode` (and table cells when applicable) into selectable elements.
function pushSlideNode(
  node: SlideNodeInput,
  slideIndex: number,
  slideNumber: number,
  slidePart: string,
  zIndexRef: { value: number },
  output: PptxSlideElement[],
): void {
  if (node.hidden) return;
  const bounds: PptxElementBounds = {
    x: node.position.x,
    y: node.position.y,
    width: Math.max(0, node.size.w),
    height: Math.max(0, node.size.h),
  };
  if (node.nodeType === "table") {
    const tableZ = zIndexRef.value;
    zIndexRef.value += 2;
    const cellElements = collectTableCellElements(
      node,
      slideIndex,
      slideNumber,
      slidePart,
      tableZ,
    );
    const tableText = cellElements
      .map((cell) => cell.text)
      .filter(Boolean)
      .join(" | ");
    output.push({
      key: `${slidePart}:${node.id}`,
      slideIndex,
      slideNumber,
      slidePart,
      nodeId: node.id,
      nodeName: node.name || "Table",
      nodeType: "table",
      text: tableText,
      bounds,
      zIndex: tableZ,
    });
    output.push(...cellElements);
    return;
  }
  if (node.nodeType === "group") {
    return;
  }
  const text = node.nodeType === "shape" ? extractTextBody(node.textBody) : "";
  output.push({
    key: `${slidePart}:${node.id}`,
    slideIndex,
    slideNumber,
    slidePart,
    nodeId: node.id,
    nodeName: node.name || node.nodeType,
    nodeType: node.nodeType,
    text,
    bounds,
    zIndex: zIndexRef.value++,
  });
}

// Aggregates grouped text-index entries into one pickable shape overlay per nested group node.
function collectGroupTextElements(params: {
  slide: Pick<SlideData, "index" | "slidePath"> & {
    nodes: readonly SlideNodeInput[];
  };
  slideNumber: number;
  slidePart: string;
  entries: readonly PptxGroupTextEntryInput[];
  directIds: ReadonlySet<string>;
  groupZById: ReadonlyMap<string, number>;
  baseZ: number;
}): PptxSlideElement[] {
  const grouped = new Map<
    string,
    {
      nodePath: string;
      lines: string[];
      minX: number;
      minY: number;
      maxX: number;
      maxY: number;
    }
  >();
  for (const entry of params.entries) {
    if (
      entry.slideIndex !== params.slide.index ||
      params.directIds.has(entry.nodeId)
    ) {
      continue;
    }
    const line = entry.text.trim();
    const x2 = entry.bounds.x + Math.max(0, entry.bounds.w);
    const y2 = entry.bounds.y + Math.max(0, entry.bounds.h);
    const existing = grouped.get(entry.nodeId);
    if (!existing) {
      grouped.set(entry.nodeId, {
        nodePath: entry.nodePath,
        lines: line ? [line] : [],
        minX: entry.bounds.x,
        minY: entry.bounds.y,
        maxX: x2,
        maxY: y2,
      });
      continue;
    }
    if (line && !existing.lines.includes(line)) existing.lines.push(line);
    existing.minX = Math.min(existing.minX, entry.bounds.x);
    existing.minY = Math.min(existing.minY, entry.bounds.y);
    existing.maxX = Math.max(existing.maxX, x2);
    existing.maxY = Math.max(existing.maxY, y2);
  }

  const results: PptxSlideElement[] = [];
  let offset = 0;
  for (const [nodeId, item] of grouped) {
    const segments = item.nodePath.split("/");
    const nodesIdx = segments.indexOf("nodes");
    const groupId =
      (nodesIdx >= 0 ? segments[nodesIdx + 1] : undefined) ?? segments[0];
    const groupZ = params.groupZById.get(groupId);
    results.push({
      key: `${params.slidePart}:group:${nodeId}`,
      slideIndex: params.slide.index,
      slideNumber: params.slideNumber,
      slidePart: params.slidePart,
      nodeId,
      nodeName: "shape",
      nodeType: "shape",
      text: item.lines.join("\n").trim(),
      bounds: {
        x: item.minX,
        y: item.minY,
        width: Math.max(0, item.maxX - item.minX),
        height: Math.max(0, item.maxY - item.minY),
      },
      zIndex: groupZ !== undefined ? groupZ : params.baseZ + offset++,
    });
  }
  return results;
}

// Builds selectable hit-test overlays for visible slide nodes, table cells, and grouped text shapes.
export function buildPresentationSlideElements(
  slide: Pick<SlideData, "index" | "slidePath"> & {
    nodes: readonly SlideNodeInput[];
  },
  firstSlideNum = 1,
  groupTextEntries: readonly PptxGroupTextEntryInput[] = [],
): PptxSlideElement[] {
  const slideNumber = firstSlideNum + slide.index;
  const slidePart = slide.slidePath || `ppt/slides/slide${slide.index + 1}.xml`;
  const output: PptxSlideElement[] = [];
  const zIndexRef = { value: 1 };
  const directIds = new Set<string>();
  const groupZById = new Map<string, number>();
  for (const node of slide.nodes) {
    if (node.nodeType === "group") {
      if (!node.hidden) groupZById.set(node.id, zIndexRef.value++);
      continue;
    }
    directIds.add(node.id);
    pushSlideNode(node, slide.index, slideNumber, slidePart, zIndexRef, output);
  }
  if (groupTextEntries.length > 0) {
    output.push(
      ...collectGroupTextElements({
        slide,
        slideNumber,
        slidePart,
        entries: groupTextEntries,
        directIds,
        groupZById,
        baseZ: zIndexRef.value,
      }),
    );
  }
  return output;
}

// Returns the topmost element containing `(x, y)`, preferring `table-cell` over `table` then highest `zIndex`.
export function hitTestPresentationElement(
  elements: readonly PptxSlideElement[],
  x: number,
  y: number,
): PptxSlideElement | null {
  let best: PptxSlideElement | null = null;
  for (const el of elements) {
    const inside =
      x >= el.bounds.x &&
      x <= el.bounds.x + el.bounds.width &&
      y >= el.bounds.y &&
      y <= el.bounds.y + el.bounds.height;
    if (!inside) continue;
    if (!best) {
      best = el;
      continue;
    }
    const elIsCell = el.nodeType === "table-cell";
    const bestIsCell = best.nodeType === "table-cell";
    if (elIsCell && !bestIsCell) {
      best = el;
    } else if (elIsCell === bestIsCell && el.zIndex >= best.zIndex) {
      best = el;
    }
  }
  return best;
}

// Produces a bounded plain-text summary for one slide from its extracted element text.
export function summarizeSlideText(
  elements: readonly PptxSlideElement[],
  fallbackLabel: string,
): string {
  const lines: string[] = [];
  for (const el of elements) {
    if (el.nodeType === "table") continue;
    const trimmed = el.text.trim();
    if (trimmed) lines.push(trimmed);
  }
  const combined = lines.join("\n").trim();
  return clampExcerpt(combined || fallbackLabel);
}

// Lazily parses raw PPTX bytes into a `PresentationData` structure with safe ZIP decompression limits.
export async function loadPptxPresentation(
  bytes: Uint8Array,
): Promise<PresentationData> {
  const files = await parseZipLazyMedia(
    cloneBytesToArrayBuffer(bytes),
    RECOMMENDED_ZIP_LIMITS,
  );
  return buildPresentation(files, { lazySlides: true });
}

const presentationTextIndexCache = new WeakMap<
  PresentationData,
  TextIndexEntry[]
>();

// Materializes a single slide's nodes and renders it into an owned disposable DOM handle.
export function renderPresentationSlideHandle(
  presentation: PresentationData,
  slide: SlideData,
  mediaUrlCache: Map<string, string>,
  onExternalNavigate?: (url: string) => void,
): { handle: SlideHandle; elements: PptxSlideElement[] } {
  materializeSlideNodes(presentation, slide);
  const handle = renderSlide(presentation, slide, {
    externalMedia: "block",
    mediaUrlCache,
    onNavigate: (target) => {
      if (target.url && onExternalNavigate) {
        onExternalNavigate(target.url);
      }
    },
  });
  let groupTextEntries = presentationTextIndexCache.get(presentation);
  if (!groupTextEntries) {
    groupTextEntries = buildTextIndex(presentation, {
      includeGroups: true,
      includeShapes: true,
      includeTables: false,
    });
    presentationTextIndexCache.set(presentation, groupTextEntries);
  }
  const elements = buildPresentationSlideElements(
    slide,
    presentation.firstSlideNum ?? 1,
    groupTextEntries,
  );
  return { handle, elements };
}
