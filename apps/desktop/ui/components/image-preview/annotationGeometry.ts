/**
 * Pure vector geometry, bounded undo/redo history, natural-pixel clamping, and PNG filename
 * helpers for the shared image lightbox annotation editor.
 */
import {
  MAX_IMAGE_ANNOTATION_HISTORY,
  MAX_IMAGE_ANNOTATION_TEXT_CHARS,
  MAX_IMAGE_ANNOTATIONS,
} from "@pamu/contracts";
import { clamp } from "es-toolkit";

export const ANNOTATION_COLOR_SWATCHES = [
  {
    token: "var(--annotation-swatch-red)",
    labelKey: "imageAnnotation.colorRed",
  },
  {
    token: "var(--annotation-swatch-amber)",
    labelKey: "imageAnnotation.colorAmber",
  },
  {
    token: "var(--annotation-swatch-green)",
    labelKey: "imageAnnotation.colorGreen",
  },
  {
    token: "var(--annotation-swatch-blue)",
    labelKey: "imageAnnotation.colorBlue",
  },
  {
    token: "var(--annotation-swatch-white)",
    labelKey: "imageAnnotation.colorWhite",
  },
] as const;

export const DEFAULT_ANNOTATION_COLOR = ANNOTATION_COLOR_SWATCHES[0].token;

export type AnnotationTool =
  "select" | "pen" | "arrow" | "rectangle" | "ellipse" | "text";

export type DrawableAnnotationTool = Exclude<AnnotationTool, "select">;

export interface AnnotationPoint {
  x: number;
  y: number;
}

export interface NaturalImageSize {
  width: number;
  height: number;
}

export interface ImageAnnotation {
  id: string;
  tool: DrawableAnnotationTool;
  points: readonly AnnotationPoint[];
  color: string;
  strokeWidth: number;
  text?: string;
}

export interface AnnotationHistoryState {
  past: ImageAnnotation[][];
  present: ImageAnnotation[];
  future: ImageAnnotation[][];
}

export interface AnnotationBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

// Returns whether another vector annotation fits under `MAX_IMAGE_ANNOTATIONS`.
export function canAddImageAnnotation(presentCount: number): boolean {
  return presentCount < MAX_IMAGE_ANNOTATIONS;
}

// Truncates annotation text strictly within `MAX_IMAGE_ANNOTATION_TEXT_CHARS`.
export function clampAnnotationText(raw: string): string {
  return raw.slice(0, MAX_IMAGE_ANNOTATION_TEXT_CHARS);
}

// Clamps one point into `[0, width] x [0, height]` natural image coordinates.
export function clampNaturalPoint(
  point: AnnotationPoint,
  naturalSize: NaturalImageSize,
): AnnotationPoint {
  return {
    x: clamp(point.x, 0, Math.max(0, naturalSize.width)),
    y: clamp(point.y, 0, Math.max(0, naturalSize.height)),
  };
}

// Converts viewport client coordinates inside `surfaceRect` into natural image pixel coordinates.
export function clientToNaturalPoint(
  clientX: number,
  clientY: number,
  surfaceRect: Pick<DOMRect, "left" | "top" | "width" | "height">,
  naturalSize: NaturalImageSize,
): AnnotationPoint {
  if (surfaceRect.width <= 0 || surfaceRect.height <= 0) {
    return { x: 0, y: 0 };
  }
  const raw = {
    x: ((clientX - surfaceRect.left) / surfaceRect.width) * naturalSize.width,
    y: ((clientY - surfaceRect.top) / surfaceRect.height) * naturalSize.height,
  };
  return clampNaturalPoint(raw, naturalSize);
}

// Translates an annotation by a uniform clamped `(dx, dy)` so shapes never deform against image edges.
export function translateAnnotation(
  annotation: ImageAnnotation,
  dx: number,
  dy: number,
  naturalSize: NaturalImageSize,
): ImageAnnotation {
  const first = annotation.points[0];
  if (!first) return annotation;
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (const point of annotation.points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  const clampedDx = clamp(dx, -minX, Math.max(0, naturalSize.width) - maxX);
  const clampedDy = clamp(dy, -minY, Math.max(0, naturalSize.height) - maxY);
  return {
    ...annotation,
    points: annotation.points.map((point) => ({
      x: point.x + clampedDx,
      y: point.y + clampedDy,
    })),
  };
}

// Estimates rendered text width in natural pixels, giving wide CJK/non-ASCII glyphs full em width.
function estimateAnnotationTextWidth(
  text: string,
  strokeWidth: number,
): number {
  let width = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    width += code > 0x7f ? strokeWidth * 6 : strokeWidth * 3.5;
  }
  return width;
}

// Computes an axis-aligned bounding box around an annotation's points with stroke padding.
export function computeAnnotationBounds(
  annotation: ImageAnnotation,
): AnnotationBounds {
  const first = annotation.points[0] ?? { x: 0, y: 0 };
  let minX = first.x;
  let maxX = first.x;
  let minY = first.y;
  let maxY = first.y;
  for (const point of annotation.points) {
    if (point.x < minX) minX = point.x;
    if (point.x > maxX) maxX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.y > maxY) maxY = point.y;
  }
  const pad = annotation.strokeWidth * 2;
  const textExtraWidth =
    annotation.tool === "text" && annotation.text
      ? estimateAnnotationTextWidth(annotation.text, annotation.strokeWidth)
      : 0;
  const textExtraHeight =
    annotation.tool === "text" ? annotation.strokeWidth * 6 : 0;
  return {
    x: minX - pad,
    y: minY - pad,
    width: Math.max(pad * 2, maxX - minX + textExtraWidth + pad * 2),
    height: Math.max(pad * 2, maxY - minY + textExtraHeight + pad * 2),
  };
}

// Keeps undo history past snapshots bounded FIFO at `MAX_IMAGE_ANNOTATION_HISTORY`.
function boundPastHistory(nextPast: ImageAnnotation[][]): ImageAnnotation[][] {
  return nextPast.length > MAX_IMAGE_ANNOTATION_HISTORY
    ? nextPast.slice(nextPast.length - MAX_IMAGE_ANNOTATION_HISTORY)
    : nextPast;
}

// Creates a fresh empty annotation undo/redo history snapshot.
export function createEmptyAnnotationHistory(): AnnotationHistoryState {
  return { past: [], present: [], future: [] };
}

// Commits a new annotation list into history, evicting the oldest undo state beyond the cap.
export function pushAnnotationHistory(
  history: AnnotationHistoryState,
  nextPresent: readonly ImageAnnotation[],
): AnnotationHistoryState {
  return {
    past: boundPastHistory([...history.past, history.present]),
    present: [...nextPresent],
    future: [],
  };
}

// Steps one snapshot backward in annotation undo history.
export function undoAnnotationHistory(
  history: AnnotationHistoryState,
): AnnotationHistoryState {
  const previous = history.past.at(-1);
  if (!previous) return history;
  return {
    past: history.past.slice(0, -1),
    present: previous,
    future: [history.present, ...history.future].slice(
      0,
      MAX_IMAGE_ANNOTATION_HISTORY,
    ),
  };
}

// Steps one snapshot forward in annotation redo history.
export function redoAnnotationHistory(
  history: AnnotationHistoryState,
): AnnotationHistoryState {
  const next = history.future[0];
  if (!next) return history;
  return {
    past: boundPastHistory([...history.past, history.present]),
    present: next,
    future: history.future.slice(1),
  };
}

// Sanitizes a lightbox title into a safe PNG filename with an `-annotated` suffix when edited.
export function toAnnotatedPngFileName(
  title: string,
  annotated: boolean,
): string {
  const stripped = title
    .trim()
    .replace(/\.[a-z0-9]{1,8}$/iu, "")
    .replace(/[<>:"/\\|?*\p{Cc}]/gu, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 72);
  const base = stripped || "image";
  return annotated ? `${base}-annotated.png` : `${base}.png`;
}

// Computes natural-pixel stroke width that looks consistent across small icons and 4K captures.
export function resolveNaturalStrokeWidth(
  naturalSize: NaturalImageSize,
): number {
  const longest = Math.max(naturalSize.width, naturalSize.height, 1);
  return Math.max(2, Math.round(longest / 260));
}
