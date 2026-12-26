/**
 * Offscreen natural-resolution PNG compositing and clipboard helpers for the shared
 * image lightbox annotation editor.
 */
import { MAX_IMAGE_ANNOTATION_EXPORT_PIXELS } from "@pamu/contracts";
import { writeClipboardText } from "@/lib/clipboard";
import {
  encodeBytesToBase64,
  INLINE_IMAGE_PREVIEW_MAX_BYTES,
} from "@/lib/format";
import { toAnnotatedPngFileName } from "./annotationGeometry";

export interface ExportedAnnotatedPng {
  blob: Blob;
  dataBase64: string;
  sizeBytes: number;
  fileName: string;
  previewUrl: string | null;
}

// Checks whether an image's natural dimensions fit within the PNG export pixel budget.
export function isWithinAnnotationExportPixelBudget(
  width: number,
  height: number,
): boolean {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    width > 0 &&
    height > 0 &&
    width * height <= MAX_IMAGE_ANNOTATION_EXPORT_PIXELS
  );
}

// Resolves `var(--token)` CSS color references against document root styles for standalone SVG export.
function resolveSvgColorToken(value: string): string {
  const match = /^var\(\s*(--[^,\s)]+)\s*(?:,\s*([^)]+))?\)$/.exec(
    value.trim(),
  );
  if (!match?.[1] || typeof document === "undefined") return value;
  const computed = getComputedStyle(document.documentElement)
    .getPropertyValue(match[1])
    .trim();
  return computed || match[2]?.trim() || value;
}

// Rasterizes `overlaySvg` (excluding selection boxes) onto the 2D canvas context.
async function drawAnnotationSvgLayer(
  ctx: CanvasRenderingContext2D,
  overlaySvg: SVGSVGElement,
  width: number,
  height: number,
): Promise<void> {
  const clone = overlaySvg.cloneNode(true) as SVGSVGElement;
  for (const el of clone.querySelectorAll("[data-annotation-selection]")) {
    el.remove();
  }
  for (const el of clone.querySelectorAll("[stroke], [fill]")) {
    for (const attr of ["stroke", "fill"] as const) {
      const val = el.getAttribute(attr);
      if (val?.includes("var(")) {
        el.setAttribute(attr, resolveSvgColorToken(val));
      }
    }
  }
  clone.setAttribute("width", String(width));
  clone.setAttribute("height", String(height));
  clone.setAttribute("overflow", "visible");
  clone.removeAttribute("class");
  clone.removeAttribute("style");
  const serialized = new XMLSerializer().serializeToString(clone);
  const objectUrl = URL.createObjectURL(
    new Blob([serialized], { type: "image/svg+xml" }),
  );
  try {
    const layer = new Image();
    layer.src = objectUrl;
    await layer.decode();
    ctx.drawImage(layer, 0, 0, width, height);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

// Composites the natural-resolution source image with optional vector annotations into a PNG payload.
export async function exportCompositedImagePng(params: {
  image: HTMLImageElement;
  overlaySvg: SVGSVGElement | null;
  title: string;
  includeAnnotations: boolean;
}): Promise<ExportedAnnotatedPng> {
  const width = params.image.naturalWidth;
  const height = params.image.naturalHeight;
  if (!isWithinAnnotationExportPixelBudget(width, height)) {
    throw new Error("pixel_budget_exceeded");
  }
  if (typeof document === "undefined") {
    throw new Error("canvas_unavailable");
  }
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas_unavailable");

  ctx.drawImage(params.image, 0, 0, width, height);
  if (params.includeAnnotations && params.overlaySvg) {
    await drawAnnotationSvgLayer(ctx, params.overlaySvg, width, height);
  }

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("export_failed"))),
      "image/png",
    );
  });
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const dataBase64 = encodeBytesToBase64(bytes);
  return {
    blob,
    dataBase64,
    sizeBytes: blob.size,
    fileName: toAnnotatedPngFileName(params.title, params.includeAnnotations),
    previewUrl:
      blob.size <= INLINE_IMAGE_PREVIEW_MAX_BYTES
        ? `data:image/png;base64,${dataBase64}`
        : null,
  };
}

// Copies the rendered image (including annotations when present) as PNG bytes or falls back to source URL text.
export async function copyLightboxImageToClipboard(params: {
  image: HTMLImageElement | null;
  overlaySvg: SVGSVGElement | null;
  title: string;
  includeAnnotations: boolean;
  fallbackSrc: string;
}): Promise<boolean> {
  if (
    params.image &&
    typeof document !== "undefined" &&
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    navigator.clipboard?.write
  ) {
    try {
      const exported = await exportCompositedImagePng({
        image: params.image,
        overlaySvg: params.overlaySvg,
        title: params.title,
        includeAnnotations: params.includeAnnotations,
      });
      await navigator.clipboard.write([
        new ClipboardItem({ "image/png": exported.blob }),
      ]);
      return true;
    } catch {
      // Fall back to copying the image source string below.
    }
  }
  if (params.fallbackSrc.startsWith("data:")) {
    return false;
  }
  return writeClipboardText(params.fallbackSrc);
}
