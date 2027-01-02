/**
 * Stateful hook backing `DocxDocumentViewer`: isolates per-instance CSS scopes via `useId()`,
 * runs `docx-preview` rendering with safe link guards, fits rendered pages to viewport width,
 * and resets zoom/metrics whenever the source document changes.
 */
import { renderAsync } from "docx-preview";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import {
  buildDocxScopeClassName,
  cloneBytesToArrayBuffer,
  computeContainerFitScale,
  installDocumentLinkGuard,
} from "./documentPreviewModel";

export const MIN_DOCX_ZOOM = 0.5;
export const MAX_DOCX_ZOOM = 2.0;
const DOCX_ZOOM_STEP = 0.25;

export interface DocxMetrics {
  fitScale: number;
  baseWidth: number;
  baseHeight: number;
}

const INITIAL_DOCX_METRICS: DocxMetrics = {
  fitScale: 1,
  baseWidth: 0,
  baseHeight: 0,
};

// Measures the rendered DOCX container and computes a bounded fit-to-width scale factor plus natural box size.
function measureDocxMetrics(
  viewport: HTMLElement | null,
  host: HTMLElement | null,
  scopeClassName: string,
): DocxMetrics | null {
  const page = host?.querySelector<HTMLElement>(`.${scopeClassName}`);
  if (!viewport || !page || page.scrollWidth <= 0) return null;
  const fitScale = computeContainerFitScale(
    viewport.clientWidth,
    page.scrollWidth,
    32,
    0.3,
    1,
  );
  return {
    fitScale,
    baseWidth: page.scrollWidth,
    baseHeight: page.scrollHeight,
  };
}

// Manages isolated `docx-preview` rendering, fit-to-width metrics, and per-file zoom reset.
export function useDocxDocumentViewer(bytes: Uint8Array) {
  const { t } = useTranslation();
  const instanceId = useId();
  const scopeClassName = useMemo(
    () => buildDocxScopeClassName(instanceId),
    [instanceId],
  );
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const bodyHostRef = useRef<HTMLDivElement | null>(null);
  const styleHostRef = useRef<HTMLDivElement | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState(1);
  const [metrics, setMetrics] = useState<DocxMetrics>(INITIAL_DOCX_METRICS);

  useEffect(() => {
    void bytes;
    setZoom(1);
    setMetrics(INITIAL_DOCX_METRICS);
  }, [bytes]);

  useEffect(() => {
    const bodyHost = bodyHostRef.current;
    const styleHost = styleHostRef.current;
    if (!bodyHost || !styleHost) return;
    let active = true;
    const detachLinks = installDocumentLinkGuard(bodyHost);
    bodyHost.replaceChildren();
    styleHost.replaceChildren();
    setLoading(true);
    setError(null);

    void renderAsync(cloneBytesToArrayBuffer(bytes), bodyHost, styleHost, {
      className: scopeClassName,
      inWrapper: true,
      ignoreFonts: true,
      breakPages: true,
      renderHeaders: true,
      renderFooters: true,
      renderFootnotes: true,
      renderEndnotes: true,
      useBase64URL: true,
    })
      .then(() => {
        if (!active) return;
        setLoading(false);
        const next = measureDocxMetrics(
          viewportRef.current,
          bodyHost,
          scopeClassName,
        );
        if (next !== null) setMetrics(next);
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
      detachLinks();
      bodyHost.replaceChildren();
      styleHost.replaceChildren();
    };
  }, [bytes, scopeClassName, t]);

  useEffect(() => {
    if (loading) return;
    const viewport = viewportRef.current;
    const bodyHost = bodyHostRef.current;
    if (!viewport || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const next = measureDocxMetrics(viewport, bodyHost, scopeClassName);
      if (next !== null) setMetrics(next);
    };
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    if (bodyHost) observer.observe(bodyHost);
    return () => observer.disconnect();
  }, [loading, scopeClassName]);

  const zoomOut = useCallback(() => {
    setZoom((z) =>
      Math.max(MIN_DOCX_ZOOM, Number((z - DOCX_ZOOM_STEP).toFixed(2))),
    );
  }, []);
  const zoomIn = useCallback(() => {
    setZoom((z) =>
      Math.min(MAX_DOCX_ZOOM, Number((z + DOCX_ZOOM_STEP).toFixed(2))),
    );
  }, []);
  const resetZoom = useCallback(() => setZoom(1), []);

  return {
    scopeClassName,
    viewportRef,
    bodyHostRef,
    styleHostRef,
    loading,
    error,
    zoom,
    metrics,
    zoomOut,
    zoomIn,
    resetZoom,
  };
}
