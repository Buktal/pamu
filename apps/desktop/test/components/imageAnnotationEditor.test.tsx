/**
 * Unit and SSR component tests for image lightbox vector annotation bounds, coordinate math,
 * bounded undo/redo history, synchronous composer receiver capture, SVG overlay primitives,
 * floating toolbar overlays, and clickable image preview/attachment triggers.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import {
  MAX_IMAGE_ANNOTATION_EXPORT_PIXELS,
  MAX_IMAGE_ANNOTATION_HISTORY,
  MAX_IMAGE_ANNOTATION_TEXT_CHARS,
  MAX_IMAGE_ANNOTATIONS,
  MAX_TURN_ATTACHMENTS,
} from "@pamu/contracts";
import { act, createElement, createRef } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  copyLightboxImageToClipboard,
  isWithinAnnotationExportPixelBudget,
} from "@/components/image-preview/annotationExport";
import {
  ANNOTATION_COLOR_SWATCHES,
  canAddImageAnnotation,
  clampAnnotationText,
  clientToNaturalPoint,
  computeAnnotationBounds,
  createEmptyAnnotationHistory,
  type ImageAnnotation,
  pushAnnotationHistory,
  redoAnnotationHistory,
  toAnnotatedPngFileName,
  translateAnnotation,
  undoAnnotationHistory,
} from "@/components/image-preview/annotationGeometry";
import { ImageAnnotationSvgOverlay } from "@/components/image-preview/ImageAnnotationSvgOverlay";
import { ImageAnnotationToolbar } from "@/components/image-preview/ImageAnnotationToolbar";
import { useLightboxImageDimensions } from "@/components/image-preview/useImageZoomPan";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AttachmentStrip } from "@/features/threads/composer-attachments/AttachmentStrip";
import { useComposerAttachmentStore } from "@/features/threads/composer-attachments/composerAttachmentStore";
import { appendImagePayloadToComposerScope } from "@/features/threads/composer-attachments/useComposerAttachments";
import { WorkspaceImagePreviewStage } from "@/features/workspace/file-preview/WorkspaceImagePreviewStage";
import {
  captureActiveImageComposerTarget,
  useImageComposerTargetStore,
} from "@/state";

beforeEach(() => {
  resetAppStateForTests();
});

function sampleShape(id: string, x = 10): ImageAnnotation {
  return {
    id,
    tool: "rectangle",
    points: [
      { x, y: 10 },
      { x: x + 40, y: 50 },
    ],
    color: ANNOTATION_COLOR_SWATCHES[0].token,
    strokeWidth: 3,
  };
}

describe("image annotation bounds, geometry, and history", () => {
  test("enforces exact annotation count, history FIFO eviction, export pixels, and text length bounds", () => {
    expect(canAddImageAnnotation(MAX_IMAGE_ANNOTATIONS - 1)).toBe(true);
    expect(canAddImageAnnotation(MAX_IMAGE_ANNOTATIONS)).toBe(false);
    expect(canAddImageAnnotation(MAX_IMAGE_ANNOTATIONS + 5)).toBe(false);

    let history = createEmptyAnnotationHistory();
    for (let i = 1; i <= MAX_IMAGE_ANNOTATION_HISTORY + 5; i += 1) {
      history = pushAnnotationHistory(history, [sampleShape(`a-${i}`, i)]);
    }
    expect(history.past.length).toBe(MAX_IMAGE_ANNOTATION_HISTORY);
    expect(history.present[0]?.id).toBe(
      `a-${MAX_IMAGE_ANNOTATION_HISTORY + 5}`,
    );

    const undone = undoAnnotationHistory(history);
    expect(undone.present[0]?.id).toBe(`a-${MAX_IMAGE_ANNOTATION_HISTORY + 4}`);
    expect(undone.future.length).toBe(1);
    const redone = redoAnnotationHistory(undone);
    expect(redone.present[0]?.id).toBe(`a-${MAX_IMAGE_ANNOTATION_HISTORY + 5}`);

    expect(isWithinAnnotationExportPixelBudget(8000, 4000)).toBe(true);
    expect(
      isWithinAnnotationExportPixelBudget(
        MAX_IMAGE_ANNOTATION_EXPORT_PIXELS,
        1,
      ),
    ).toBe(true);
    expect(
      isWithinAnnotationExportPixelBudget(
        MAX_IMAGE_ANNOTATION_EXPORT_PIXELS + 1,
        1,
      ),
    ).toBe(false);
    expect(isWithinAnnotationExportPixelBudget(0, 100)).toBe(false);

    expect(
      clampAnnotationText("x".repeat(MAX_IMAGE_ANNOTATION_TEXT_CHARS + 25))
        .length,
    ).toBe(MAX_IMAGE_ANNOTATION_TEXT_CHARS);
  });

  test("maps client points to natural coordinates, clamps translations, and sanitizes filenames", () => {
    const mapped = clientToNaturalPoint(
      150,
      75,
      { left: 50, top: 25, width: 200, height: 100 },
      { width: 800, height: 400 },
    );
    expect(mapped).toEqual({ x: 400, y: 200 });

    const clamped = translateAnnotation(sampleShape("clamp-1", 90), 500, -50, {
      width: 200,
      height: 100,
    });
    expect(clamped.points).toEqual([
      { x: 160, y: 0 },
      { x: 200, y: 40 },
    ]);

    const cjkBounds = computeAnnotationBounds({
      id: "cjk-1",
      tool: "text",
      points: [{ x: 10, y: 10 }],
      color: "#ef4444",
      strokeWidth: 4,
      text: "你好世界",
    });
    const asciiBounds = computeAnnotationBounds({
      id: "ascii-1",
      tool: "text",
      points: [{ x: 10, y: 10 }],
      color: "#ef4444",
      strokeWidth: 4,
      text: "abcd",
    });
    expect(cjkBounds.width).toBeGreaterThan(asciiBounds.width);

    expect(toAnnotatedPngFileName("screen:shot?.jpg", true)).toBe(
      "screen-shot-annotated.png",
    );
    expect(toAnnotatedPngFileName("  ", false)).toBe("image.png");
    expect(toAnnotatedPngFileName("diagram.png", true)).toBe(
      "diagram-annotated.png",
    );
  });
});

describe("imageComposerTargetStore synchronous capture & isolation", () => {
  test("rejects unmounted or disabled receivers and respects attachment cap", async () => {
    expect(captureActiveImageComposerTarget()).toBeNull();

    const appended: string[] = [];
    const unregister = useImageComposerTargetStore.getState().registerReceiver({
      scopeKey: "thread-1",
      disabled: false,
      append: (payload) => {
        appended.push(payload.fileName);
        return true;
      },
    });
    const captured = captureActiveImageComposerTarget();
    expect(captured?.scopeKey).toBe("thread-1");
    expect(
      captured?.append({
        fileName: "ok.png",
        dataBase64: "AAAA",
        sizeBytes: 3,
        previewUrl: null,
      }),
    ).toBe(true);
    expect(appended).toEqual(["ok.png"]);

    // After unmount, the stale captured target must refuse appending to avoid cross-thread leakage.
    unregister();
    expect(
      captured?.append({
        fileName: "late.png",
        dataBase64: "AAAA",
        sizeBytes: 3,
        previewUrl: null,
      }),
    ).toBe(false);
    expect(appended).toEqual(["ok.png"]);

    // Disabled receivers are skipped during capture.
    const unregisterDisabled = useImageComposerTargetStore
      .getState()
      .registerReceiver({
        scopeKey: "thread-disabled",
        disabled: true,
        append: () => true,
      });
    expect(captureActiveImageComposerTarget()).toBeNull();
    unregisterDisabled();

    // Verify real `appendImagePayloadToComposerScope` accepts valid images when cleared error key is `undefined`
    // and rejects once `MAX_TURN_ATTACHMENTS` is reached.
    const unregisterReal = useImageComposerTargetStore
      .getState()
      .registerReceiver({
        scopeKey: "thread-cap",
        disabled: false,
        append: (payload) =>
          appendImagePayloadToComposerScope("thread-cap", payload),
      });
    const realTarget = captureActiveImageComposerTarget();
    for (let i = 0; i < MAX_TURN_ATTACHMENTS; i += 1) {
      expect(
        realTarget?.append({
          fileName: `shot-${i}.png`,
          dataBase64: "AAAA",
          sizeBytes: 3,
          previewUrl: null,
        }),
      ).toBe(true);
    }
    expect(
      useComposerAttachmentStore.getState().scopeErrors["thread-cap"],
    ).toBeUndefined();
    expect(
      realTarget?.append({
        fileName: "overflow.png",
        dataBase64: "AAAA",
        sizeBytes: 3,
        previewUrl: null,
      }),
    ).toBe(false);
    unregisterReal();

    // Verify clipboard fallback refuses to dump raw data URLs when PNG export is unavailable.
    await expect(
      copyLightboxImageToClipboard({
        image: null,
        overlaySvg: null,
        title: "inline",
        includeAnnotations: false,
        fallbackSrc: "data:image/png;base64,AAAA",
      }),
    ).resolves.toBe(false);
  });
});

function LightboxDimsHarness({
  open,
  src,
  imgRef,
  onState,
}: {
  open: boolean;
  src: string | null;
  imgRef: { current: HTMLImageElement | null };
  onState: (state: ReturnType<typeof useLightboxImageDimensions>) => void;
}) {
  onState(useLightboxImageDimensions(open, src, imgRef));
  return null;
}

describe("annotation SVG overlay, toolbar, and preview triggers", () => {
  test("renders all 5 SVG annotation primitives and selection highlight box", () => {
    const svgRef = createRef<SVGSVGElement | null>();
    const annotations: ImageAnnotation[] = [
      {
        id: "p1",
        tool: "pen",
        points: [
          { x: 1, y: 1 },
          { x: 20, y: 15 },
        ],
        color: "#ef4444",
        strokeWidth: 3,
      },
      {
        id: "a1",
        tool: "arrow",
        points: [
          { x: 5, y: 5 },
          { x: 50, y: 40 },
        ],
        color: "#f59e0b",
        strokeWidth: 3,
      },
      sampleShape("r1", 10),
      {
        id: "e1",
        tool: "ellipse",
        points: [
          { x: 15, y: 15 },
          { x: 80, y: 60 },
        ],
        color: "#22c55e",
        strokeWidth: 3,
      },
      {
        id: "t1",
        tool: "text",
        points: [{ x: 30, y: 30 }],
        color: "#3b82f6",
        strokeWidth: 3,
        text: "Bug here",
      },
    ];
    const html = renderToStaticMarkup(
      <ImageAnnotationSvgOverlay
        svgRef={svgRef}
        naturalSize={{ width: 200, height: 150 }}
        annotations={annotations}
        selectedId="r1"
        interactive
      />,
    );
    expect(html).toContain('data-testid="image-annotation-svg-overlay"');
    expect(html).toContain("<polyline");
    expect(html).toContain("<path");
    expect(html).toContain("<rect");
    expect(html).toContain("<ellipse");
    expect(html).toContain("Bug here");
    expect(html).toContain("data-annotation-selection");
  });

  test("renders floating annotation toolbar, text bar, and unsaved discard bar", () => {
    const html = renderToStaticMarkup(
      <TooltipProvider delay={0}>
        <ImageAnnotationToolbar
          editing
          tool="arrow"
          color={ANNOTATION_COLOR_SWATCHES[2].token}
          canUndo
          canRedo={false}
          disabled={false}
          textDraftValue="Note"
          pendingDiscard
          canAddToChat
          onToolChange={() => {}}
          onColorChange={() => {}}
          onUndo={() => {}}
          onRedo={() => {}}
          onTextDraftChange={() => {}}
          onCommitTextDraft={() => {}}
          onCancelTextDraft={() => {}}
          onKeepEditing={() => {}}
          onDiscardAndClose={() => {}}
          onSaveAndClose={() => {}}
        />
      </TooltipProvider>,
    );
    expect(html).toContain('data-testid="image-annotation-toolbar"');
    expect(html).toContain('data-annotation-tool="arrow"');
    expect(html).toContain(
      'data-annotation-color="var(--annotation-swatch-green)"',
    );
    expect(html).toContain('data-testid="image-annotation-text-input-bar"');
    expect(html).toContain('data-testid="image-annotation-discard-bar"');
  });

  test("renders clickable preview triggers in WorkspaceImagePreviewStage and AttachmentStrip", () => {
    const stageHtml = renderToStaticMarkup(
      <WorkspaceImagePreviewStage
        kind="image"
        fileName="shot.png"
        src="data:image/png;base64,AAAA"
        mimeType="image/png"
        byteLength={2048}
        imageDimensions={{ width: 640, height: 480 }}
      />,
    );
    expect(stageHtml).toContain(
      'data-testid="workspace-image-preview-trigger"',
    );
    expect(stageHtml).toContain(
      'data-testid="workspace-image-annotate-button"',
    );
    expect(stageHtml).toContain("640 × 480");

    const stripHtml = renderToStaticMarkup(
      <TooltipProvider delay={0}>
        <AttachmentStrip
          items={[
            {
              id: "att-1",
              stagedId: "s-1",
              fileName: "preview.png",
              mimeType: "image/png",
              sizeBytes: 1200,
              source: "paste",
              status: "ready",
              error: null,
              thumbnailDataUrl: "data:image/png;base64,AAAA",
              retryInput: {
                kind: "inlineBytes",
                fileName: "preview.png",
                mimeType: "image/png",
                dataBase64: "AAAA",
                source: "paste",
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
  });

  test("resolves cached complete image dimensions on lightbox mount without requiring a fresh onLoad event", async () => {
    const ownerDocument = {
      nodeType: 9,
      defaultView: null,
      addEventListener() {},
      removeEventListener() {},
    };
    const container = {
      nodeType: 1,
      tagName: "DIV",
      nodeName: "DIV",
      ownerDocument,
      childNodes: [],
      firstChild: null,
      lastChild: null,
      textContent: "",
      appendChild() {},
      removeChild() {},
      insertBefore() {},
      addEventListener() {},
      removeEventListener() {},
    } as unknown as HTMLElement;
    const originalWindow = globalThis.window;
    const prevAct = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean })
      .IS_REACT_ACT_ENVIRONMENT;
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        document: { activeElement: null },
        HTMLIFrameElement: class FakeIFrame {},
      },
      configurable: true,
      writable: true,
    });
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(container);
    const imgRef = {
      current: {
        complete: true,
        naturalWidth: 640,
        naturalHeight: 480,
      } as HTMLImageElement,
    };
    const latest: {
      current: ReturnType<typeof useLightboxImageDimensions> | null;
    } = { current: null };
    const onState = (state: ReturnType<typeof useLightboxImageDimensions>) => {
      latest.current = state;
    };

    try {
      await act(async () => {
        root.render(
          createElement(LightboxDimsHarness, {
            open: true,
            src: "data:image/png;base64,AAAA",
            imgRef,
            onState,
          }),
        );
      });
      expect(latest.current?.dims).toEqual({ width: 640, height: 480 });

      // Switching to an image that has not yet finished loading clears stale dimensions.
      imgRef.current = {
        complete: false,
        naturalWidth: 0,
        naturalHeight: 0,
      } as HTMLImageElement;
      await act(async () => {
        root.render(
          createElement(LightboxDimsHarness, {
            open: true,
            src: "data:image/png;base64,BBBB",
            imgRef,
            onState,
          }),
        );
      });
      expect(latest.current?.dims).toBeNull();

      // Reopening with a cached image attached via callback ref populates dimensions immediately.
      const cachedNode = {
        complete: true,
        naturalWidth: 800,
        naturalHeight: 600,
      } as HTMLImageElement;
      await act(async () => {
        latest.current?.bindImageRef(cachedNode);
      });
      expect(latest.current?.dims).toEqual({ width: 800, height: 600 });
    } finally {
      await act(async () => {
        root.unmount();
      });
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      (
        globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
      ).IS_REACT_ACT_ENVIRONMENT = prevAct;
    }
  });
});
