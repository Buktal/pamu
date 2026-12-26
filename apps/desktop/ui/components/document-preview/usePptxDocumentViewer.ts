/**
 * Headless state hook driving the PPTX viewer: async ZIP parsing, per-slide handle disposal,
 * container-fit scaling via `ResizeObserver`, element hit-testing, and `sourceKind: "pptx"` quoting.
 */
import type { PresentationData } from "@aiden0z/pptx-renderer/browser";
import { MAX_PPTX_ELEMENT_COMMENT_CHARS } from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { notifySelectionQuoteLimit } from "@/components/selection-bar";
import {
  appToast,
  createSelectionQuoteId,
  useSelectionQuoteStore,
} from "@/state";
import {
  cloneBytesForWorker,
  computeContainerFitScale,
  sanitizeDocumentExternalHref,
} from "./documentPreviewModel";
import {
  hitTestPresentationElement,
  loadPptxPresentation,
  type PptxSlideElement,
  renderPresentationSlideHandle,
  summarizeSlideText,
} from "./pptxPreviewEngine";

export const MIN_PPTX_ZOOM = 0.5;
export const MAX_PPTX_ZOOM = 2.0;

interface UsePptxDocumentViewerOptions {
  bytes: Uint8Array;
  fileName: string;
  relativePath?: string;
  targetScopeId?: string | null;
  viewportRef: RefObject<HTMLElement | null>;
  stageHostRef: RefObject<HTMLDivElement | null>;
}

// Loads raw PPTX bytes into a lazy `PresentationData` object with revoked blob URL cleanup.
function usePptxLoader(bytes: Uint8Array, t: TFunction) {
  const [presentation, setPresentation] = useState<PresentationData | null>(
    null,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const mediaUrlCacheRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setPresentation(null);
    for (const url of mediaUrlCacheRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    mediaUrlCacheRef.current.clear();

    void loadPptxPresentation(cloneBytesForWorker(bytes))
      .then((loaded) => {
        if (!active) return;
        setPresentation(loaded);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!active) return;
        setError(
          err instanceof Error
            ? err.message
            : t("documentPreview.loadErrorDescription"),
        );
        setLoading(false);
      });

    return () => {
      active = false;
      for (const url of mediaUrlCacheRef.current.values()) {
        URL.revokeObjectURL(url);
      }
      mediaUrlCacheRef.current.clear();
    };
  }, [bytes, t]);

  return { presentation, loading, error, mediaUrlCacheRef };
}

// Mounts one slide DOM handle at a time, tracks viewport fit scale, and exposes hit-test overlays.
function usePptxSlideStage(params: {
  presentation: PresentationData | null;
  slideIndex: number;
  slideWidth: number;
  mediaUrlCacheRef: RefObject<Map<string, string>>;
  viewportRef: RefObject<HTMLElement | null>;
  stageHostRef: RefObject<HTMLDivElement | null>;
}) {
  const {
    presentation,
    slideIndex,
    slideWidth,
    mediaUrlCacheRef,
    viewportRef,
    stageHostRef,
  } = params;
  const [fitScale, setFitScale] = useState(1);
  const [elements, setElements] = useState<PptxSlideElement[]>([]);

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const measure = () =>
      setFitScale(
        computeContainerFitScale(viewport.clientWidth, slideWidth, 40, 0.15, 2),
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, [slideWidth, viewportRef]);

  useEffect(() => {
    const host = stageHostRef.current;
    const slide = presentation?.slides[slideIndex];
    if (!host || !presentation || !slide) {
      setElements([]);
      return;
    }
    host.replaceChildren();
    const { handle, elements: slideElements } = renderPresentationSlideHandle(
      presentation,
      slide,
      mediaUrlCacheRef.current,
      (url) => {
        const safe = sanitizeDocumentExternalHref(url);
        if (safe) void openExternalUrl(safe);
      },
    );
    host.appendChild(handle.element);
    setElements(slideElements);
    return () => {
      handle.dispose();
      host.replaceChildren();
    };
  }, [mediaUrlCacheRef, presentation, slideIndex, stageHostRef]);

  return { fitScale, elements };
}

// Appends one validated slide or picked element reference onto `targetScopeId` with toast feedback.
function commitPptxQuote(params: {
  targetScopeId: string | null;
  presentation: PresentationData | null;
  slideIndex: number;
  firstSlideNum: number;
  slideWidth: number;
  slideHeight: number;
  elements: readonly PptxSlideElement[];
  element: PptxSlideElement | null;
  noteDraft: string;
  path: string;
  t: TFunction;
}): boolean {
  const { targetScopeId, element, t } = params;
  if (!targetScopeId) {
    appToast.error(t("documentPreview.noComposer"));
    return false;
  }
  const slide = params.presentation?.slides[params.slideIndex];
  const slideNumber = params.firstSlideNum + params.slideIndex;
  const slidePart =
    slide?.slidePath || `ppt/slides/slide${params.slideIndex + 1}.xml`;
  const comment = params.noteDraft
    .trim()
    .slice(0, MAX_PPTX_ELEMENT_COMMENT_CHARS);
  const fallbackSlideLabel = t("documentPreview.elementSlideLabel", {
    slide: slideNumber,
  });
  const text = element
    ? element.text.trim() || element.nodeName || fallbackSlideLabel
    : summarizeSlideText(params.elements, fallbackSlideLabel);

  const quoteStore = useSelectionQuoteStore.getState();
  const resolvedScopeId = quoteStore.resolveTargetQuoteScope(targetScopeId);
  const result = quoteStore.appendQuote(resolvedScopeId, {
    id: createSelectionQuoteId(),
    text,
    sourceKind: "pptx",
    path: params.path,
    pptxElement: element
      ? {
          slideNumber: element.slideNumber,
          slidePart: element.slidePart,
          nodeId: element.nodeId,
          nodeName: element.nodeName,
          nodeType: element.nodeType,
          ...(element.rowIndex !== undefined
            ? { rowIndex: element.rowIndex }
            : {}),
          ...(element.cellIndex !== undefined
            ? { cellIndex: element.cellIndex }
            : {}),
          bounds: element.bounds,
          ...(comment ? { comment } : {}),
        }
      : {
          slideNumber,
          slidePart,
          nodeId: `slide-${slideNumber}`,
          nodeName: fallbackSlideLabel,
          nodeType: "slide",
          bounds: {
            x: 0,
            y: 0,
            width: params.slideWidth,
            height: params.slideHeight,
          },
          ...(comment ? { comment } : {}),
        },
  });

  if (!result.ok) {
    notifySelectionQuoteLimit(result.reason, t);
    return false;
  }
  appToast.success(
    result.duplicate
      ? t("documentPreview.updatedInChat")
      : t("documentPreview.addedToChat"),
  );
  return true;
}

// Manages presentation element picking, hover highlights, inline notes, and quote commits.
function usePptxPickState(params: {
  elements: readonly PptxSlideElement[];
  slideWidth: number;
  slideHeight: number;
  resetKey: string;
  targetScopeId: string | null;
  presentation: PresentationData | null;
  slideIndex: number;
  firstSlideNum: number;
  path: string;
  t: TFunction;
}) {
  const { elements, slideWidth, slideHeight, resetKey } = params;
  const [picking, setPicking] = useState(false);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selectedElement, setSelectedElement] =
    useState<PptxSlideElement | null>(null);
  const [noteDraft, setNoteDraft] = useState("");
  const noteInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    void resetKey;
    setSelectedElement(null);
    setHoveredKey(null);
    setNoteDraft("");
  }, [resetKey]);

  useEffect(() => {
    if (selectedElement) noteInputRef.current?.focus();
  }, [selectedElement]);

  const hitAt = useCallback(
    (clientX: number, clientY: number, rect: DOMRect) => {
      if (!picking || rect.width <= 0 || rect.height <= 0) return null;
      const x = ((clientX - rect.left) / rect.width) * slideWidth;
      const y = ((clientY - rect.top) / rect.height) * slideHeight;
      return hitTestPresentationElement(elements, x, y);
    },
    [elements, picking, slideHeight, slideWidth],
  );

  const queue = useCallback(
    (element: PptxSlideElement | null) => {
      if (commitPptxQuote({ ...params, element, noteDraft })) {
        setSelectedElement(null);
        setNoteDraft("");
        setPicking(false);
      }
    },
    [noteDraft, params],
  );

  const hoveredElement = useMemo(
    () => elements.find((item) => item.key === hoveredKey) ?? null,
    [elements, hoveredKey],
  );

  return {
    picking,
    togglePicking: () => {
      setPicking((prev) => !prev);
      setSelectedElement(null);
      setHoveredKey(null);
      setNoteDraft("");
    },
    hoveredElement,
    selectedElement,
    noteDraft,
    noteInputRef,
    setNoteDraft: (val: string) =>
      setNoteDraft(val.slice(0, MAX_PPTX_ELEMENT_COMMENT_CHARS)),
    clearSelection: () => {
      setSelectedElement(null);
      setNoteDraft("");
    },
    handleOverlayPointerMove: (x: number, y: number, rect: DOMRect) =>
      setHoveredKey(hitAt(x, y, rect)?.key ?? null),
    handleOverlayClick: (x: number, y: number, rect: DOMRect) =>
      setSelectedElement(hitAt(x, y, rect)),
    referenceCurrentSlide: () => queue(null),
    referenceSelectedElement: () => {
      if (selectedElement) queue(selectedElement);
    },
  };
}

// Coordinates PPTX loading, slide navigation, zoom, auto-fit stage rendering, and composer quoting.
export function usePptxDocumentViewer(options: UsePptxDocumentViewerOptions) {
  const { t } = useTranslation();
  const loader = usePptxLoader(options.bytes, t);
  const [slideIndex, setSlideIndex] = useState(0);
  const [slideInput, setSlideInput] = useState("1");
  const [zoom, setZoom] = useState(1);

  useEffect(() => {
    void options.bytes;
    setSlideIndex(0);
    setSlideInput("1");
    setZoom(1);
  }, [options.bytes]);

  const slideCount = loader.presentation?.slides.length ?? 0;
  const slideWidth = loader.presentation?.width ?? 960;
  const slideHeight = loader.presentation?.height ?? 540;
  const firstSlideNum = loader.presentation?.firstSlideNum ?? 1;

  const stage = usePptxSlideStage({
    presentation: loader.presentation,
    slideIndex,
    slideWidth,
    mediaUrlCacheRef: loader.mediaUrlCacheRef,
    viewportRef: options.viewportRef,
    stageHostRef: options.stageHostRef,
  });

  const pick = usePptxPickState({
    elements: stage.elements,
    slideWidth,
    slideHeight,
    resetKey: `${options.relativePath ?? options.fileName}:${slideIndex}:${loader.presentation ? 1 : 0}`,
    targetScopeId: options.targetScopeId ?? null,
    presentation: loader.presentation,
    slideIndex,
    firstSlideNum,
    path: options.relativePath ?? options.fileName,
    t,
  });

  const goToSlide = useCallback(
    (nextIndex: number) => {
      if (slideCount <= 0) return;
      const clamped = Math.max(0, Math.min(slideCount - 1, nextIndex));
      setSlideIndex(clamped);
      setSlideInput(String(clamped + 1));
    },
    [slideCount],
  );

  return {
    loading: loader.loading,
    error: loader.error,
    slideCount,
    slideIndex,
    slideInput,
    setSlideInput,
    commitSlideInput: () => {
      const parsed = Number.parseInt(slideInput.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        setSlideInput(String(slideIndex + 1));
        return;
      }
      goToSlide(parsed - 1);
    },
    goToSlide,
    slideWidth,
    slideHeight,
    effectiveScale: stage.fitScale * zoom,
    zoom,
    zoomPercent: Math.round(zoom * 100),
    zoomIn: () =>
      setZoom((z) => Math.min(MAX_PPTX_ZOOM, Number((z + 0.25).toFixed(2)))),
    zoomOut: () =>
      setZoom((z) => Math.max(MIN_PPTX_ZOOM, Number((z - 0.25).toFixed(2)))),
    resetZoom: () => setZoom(1),
    ...pick,
    canReference: Boolean(options.targetScopeId),
  };
}
