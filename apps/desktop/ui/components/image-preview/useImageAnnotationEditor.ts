/**
 * Stateful headless hook owning vector annotation editing, pointer-captured natural-pixel
 * drawing/dragging, bounded undo/redo, unsaved-close guarding, and composite PNG export.
 */
import {
  MAX_IMAGE_ANNOTATION_PEN_POINTS,
  MAX_IMAGE_ANNOTATIONS,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { isImeComposing } from "@/lib/shortcuts";
import { appToast, captureActiveImageComposerTarget } from "@/state";
import {
  exportCompositedImagePng,
  isWithinAnnotationExportPixelBudget,
} from "./annotationExport";
import {
  type AnnotationHistoryState,
  type AnnotationPoint,
  type AnnotationTool,
  canAddImageAnnotation,
  clampAnnotationText,
  clientToNaturalPoint,
  createEmptyAnnotationHistory,
  DEFAULT_ANNOTATION_COLOR,
  type ImageAnnotation,
  type NaturalImageSize,
  pushAnnotationHistory,
  redoAnnotationHistory,
  resolveNaturalStrokeWidth,
  translateAnnotation,
  undoAnnotationHistory,
} from "./annotationGeometry";

interface ActiveGesture {
  pointerId: number;
  startNatural: AnnotationPoint;
  annotation: ImageAnnotation;
  moving: boolean;
}

interface UseImageAnnotationEditorOptions {
  open: boolean;
  resetKey: string | null;
  defaultEditing?: boolean;
  title: string;
  naturalSize: NaturalImageSize;
  imgRef: RefObject<HTMLImageElement | null>;
  svgRef: RefObject<SVGSVGElement | null>;
  onCloseComplete: () => void;
}

interface PointerHandlerParams {
  editing: boolean;
  tool: AnnotationTool;
  color: string;
  disabled: boolean;
  naturalSize: NaturalImageSize;
  present: readonly ImageAnnotation[];
  pendingTextCount: number;
  setTextDraft: (next: ImageAnnotation | null) => void;
  setSelectedId: (id: string | null) => void;
  setDraft: (next: ImageAnnotation | null) => void;
  commitAnnotations: (next: readonly ImageAnnotation[]) => void;
  commitTextIfPresent: () => void;
  onLimitReached: () => void;
}

// Processes a primary pointer-down inside the image surface and starts select-drag, text, or drawing.
function beginSurfaceGesture(
  event: ReactPointerEvent<HTMLDivElement>,
  params: PointerHandlerParams,
  setDraggingAnnotation: (dragging: boolean) => void,
  setCurrentDraft: (next: ImageAnnotation | null) => void,
): ActiveGesture | null {
  if (
    !params.editing ||
    params.disabled ||
    event.button !== 0 ||
    params.naturalSize.width <= 0 ||
    params.naturalSize.height <= 0
  ) {
    return null;
  }
  const rect = event.currentTarget.getBoundingClientRect();
  const startNatural = clientToNaturalPoint(
    event.clientX,
    event.clientY,
    rect,
    params.naturalSize,
  );
  if (params.tool === "select") {
    const hitId = (event.target as Element | null)
      ?.closest("[data-annotation-id]")
      ?.getAttribute("data-annotation-id");
    const hit = hitId
      ? params.present.find((item) => item.id === hitId)
      : undefined;
    if (!hit) {
      params.setSelectedId(null);
      return null;
    }
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    params.setSelectedId(hit.id);
    setDraggingAnnotation(true);
    return {
      pointerId: event.pointerId,
      startNatural,
      annotation: hit,
      moving: true,
    };
  }
  event.preventDefault();
  event.stopPropagation();
  if (params.tool === "text") {
    params.commitTextIfPresent();
    if (
      !canAddImageAnnotation(params.present.length + params.pendingTextCount)
    ) {
      params.onLimitReached();
      return null;
    }
    params.setTextDraft({
      id: crypto.randomUUID(),
      tool: "text",
      color: params.color,
      strokeWidth: resolveNaturalStrokeWidth(params.naturalSize),
      points: [startNatural],
      text: "",
    });
    return null;
  }
  if (!canAddImageAnnotation(params.present.length)) {
    params.onLimitReached();
    return null;
  }
  event.currentTarget.setPointerCapture(event.pointerId);
  const created: ImageAnnotation = {
    id: crypto.randomUUID(),
    tool: params.tool,
    color: params.color,
    strokeWidth: resolveNaturalStrokeWidth(params.naturalSize),
    points: [startNatural],
  };
  setCurrentDraft(created);
  return {
    pointerId: event.pointerId,
    startNatural,
    annotation: created,
    moving: false,
  };
}

// Builds a dialog-scoped keydown handler for Mod+Z, Mod+Shift+Z, and Delete/Backspace while editing.
function createAnnotationKeyDownHandler(params: {
  enabled: boolean;
  disabled: boolean;
  selectedId: string | null;
  onUndo: () => void;
  onRedo: () => void;
  onDeleteSelected: () => void;
}) {
  return (event: React.KeyboardEvent<HTMLElement>) => {
    if (!params.enabled || params.disabled) return;
    if (isImeComposing(event.nativeEvent)) return;
    const target = event.target;
    if (
      target instanceof Element &&
      target.closest('input, textarea, [contenteditable="true"]')
    ) {
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey) params.onRedo();
      else params.onUndo();
      return;
    }
    if (
      params.selectedId &&
      (event.key === "Delete" || event.key === "Backspace")
    ) {
      event.preventDefault();
      params.onDeleteSelected();
    }
  };
}

// Manages pointer-captured drag/draw gestures mapped directly into natural image pixel space.
function useAnnotationPointerHandlers(params: PointerHandlerParams) {
  const gestureRef = useRef<ActiveGesture | null>(null);
  const draftRef = useRef<ImageAnnotation | null>(null);
  const [draggingAnnotation, setDraggingAnnotation] = useState(false);

  const setCurrentDraft = useCallback(
    (next: ImageAnnotation | null) => {
      draftRef.current = next;
      params.setDraft(next);
    },
    [params.setDraft],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const started = beginSurfaceGesture(
        event,
        params,
        setDraggingAnnotation,
        setCurrentDraft,
      );
      if (started) gestureRef.current = started;
    },
    [params, setCurrentDraft],
  );

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      const current = clientToNaturalPoint(
        event.clientX,
        event.clientY,
        rect,
        params.naturalSize,
      );
      if (gesture.moving) {
        setCurrentDraft(
          translateAnnotation(
            gesture.annotation,
            current.x - gesture.startNatural.x,
            current.y - gesture.startNatural.y,
            params.naturalSize,
          ),
        );
        return;
      }
      let nextPoints: readonly AnnotationPoint[];
      if (gesture.annotation.tool === "pen") {
        const currentPoints =
          draftRef.current?.points ?? gesture.annotation.points;
        const last = currentPoints.at(-1);
        if (last && Math.hypot(current.x - last.x, current.y - last.y) < 1.5) {
          return;
        }
        nextPoints =
          currentPoints.length >= MAX_IMAGE_ANNOTATION_PEN_POINTS
            ? [...currentPoints.slice(0, -1), current]
            : [...currentPoints, current];
      } else {
        nextPoints = [gesture.startNatural, current];
      }
      setCurrentDraft({ ...gesture.annotation, points: nextPoints });
    },
    [params.naturalSize, setCurrentDraft],
  );

  const handlePointerEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      event.stopPropagation();
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const completed =
        event.type === "pointerup" ||
        (event.type === "lostpointercapture" && event.buttons === 0);
      const finished = draftRef.current;
      const firstPt = finished?.points[0];
      const lastPt = finished?.points.at(-1);
      const isDrawableShape =
        finished &&
        (finished.tool === "pen" ||
          (firstPt !== undefined &&
            lastPt !== undefined &&
            (Math.abs(lastPt.x - firstPt.x) > 1 ||
              Math.abs(lastPt.y - firstPt.y) > 1)));
      if (completed && finished && (gesture.moving || isDrawableShape)) {
        const nextList = gesture.moving
          ? params.present.map((item) =>
              item.id === finished.id ? finished : item,
            )
          : [...params.present, finished];
        params.commitAnnotations(nextList);
      }
      setCurrentDraft(null);
      gestureRef.current = null;
      setDraggingAnnotation(false);
    },
    [params, setCurrentDraft],
  );

  return {
    draggingAnnotation,
    handlePointerDown,
    handlePointerMove,
    handlePointerEnd,
  };
}

// Exports the lightbox image (with optional vector annotations) into a synchronously captured composer.
async function exportAndAppendToComposer(params: {
  image: HTMLImageElement;
  overlaySvg: SVGSVGElement | null;
  title: string;
  includeAnnotations: boolean;
  t: TFunction;
}): Promise<boolean> {
  const target = captureActiveImageComposerTarget();
  if (!target) {
    appToast.error(params.t("imageAnnotation.noComposer"));
    return false;
  }
  if (
    !isWithinAnnotationExportPixelBudget(
      params.image.naturalWidth,
      params.image.naturalHeight,
    )
  ) {
    appToast.error(params.t("imageAnnotation.pixelBudgetExceeded"));
    return false;
  }
  try {
    const exported = await exportCompositedImagePng({
      image: params.image,
      overlaySvg: params.overlaySvg,
      title: params.title,
      includeAnnotations: params.includeAnnotations,
    });
    const accepted = target.append({
      fileName: exported.fileName,
      dataBase64: exported.dataBase64,
      sizeBytes: exported.sizeBytes,
      previewUrl: exported.previewUrl,
    });
    if (!accepted) {
      appToast.error(params.t("imageAnnotation.addFailed"));
      return false;
    }
    appToast.success(params.t("imageAnnotation.addedToChat"));
    return true;
  } catch {
    appToast.error(params.t("imageAnnotation.exportFailed"));
    return false;
  }
}

// Manages bounded annotation history, selection state, and in-flight text/shape drafts.
function useAnnotationHistoryController() {
  const [history, setHistory] = useState<AnnotationHistoryState>(
    createEmptyAnnotationHistory,
  );
  const [draft, setDraft] = useState<ImageAnnotation | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<ImageAnnotation | null>(null);

  const resetHistory = useCallback(() => {
    setHistory(createEmptyAnnotationHistory());
    setDraft(null);
    setSelectedId(null);
    setTextDraft(null);
  }, []);

  const commitAnnotations = useCallback((next: readonly ImageAnnotation[]) => {
    setHistory((current) => pushAnnotationHistory(current, next));
  }, []);

  const commitTextIfPresent = useCallback(() => {
    if (!textDraft) return;
    const trimmed = textDraft.text?.trim() ?? "";
    if (trimmed.length > 0) {
      setHistory((current) =>
        canAddImageAnnotation(current.present.length)
          ? pushAnnotationHistory(current, [
              ...current.present,
              { ...textDraft, text: clampAnnotationText(trimmed) },
            ])
          : current,
      );
    }
    setTextDraft(null);
  }, [textDraft]);

  const undo = useCallback(() => {
    setHistory(undoAnnotationHistory);
    setSelectedId(null);
    setTextDraft(null);
  }, []);

  const redo = useCallback(() => {
    setHistory(redoAnnotationHistory);
    setSelectedId(null);
    setTextDraft(null);
  }, []);

  const deleteSelected = useCallback(() => {
    if (!selectedId) return;
    setHistory((current) =>
      pushAnnotationHistory(
        current,
        current.present.filter((item) => item.id !== selectedId),
      ),
    );
    setSelectedId(null);
  }, [selectedId]);

  const displayedAnnotations = useMemo(() => {
    const next = history.present.map((item) =>
      draft?.id === item.id ? draft : item,
    );
    if (draft && !history.present.some((item) => item.id === draft.id)) {
      next.push(draft);
    }
    if (textDraft?.text?.trim()) next.push(textDraft);
    return next;
  }, [draft, history.present, textDraft]);

  return {
    history,
    selectedId,
    setSelectedId,
    setDraft,
    textDraft,
    setTextDraft,
    displayedAnnotations,
    dirty: displayedAnnotations.length > 0,
    resetHistory,
    commitAnnotations,
    commitTextIfPresent,
    undo,
    redo,
    deleteSelected,
  };
}

// Manages unsaved-close guarding and async composite PNG submission to the active composer.
function useAnnotationCloseAndSave(params: {
  options: UseImageAnnotationEditorOptions;
  dirty: boolean;
  commitTextIfPresent: () => void;
  resetAll: () => void;
  t: TFunction;
}) {
  const { options, dirty, commitTextIfPresent, resetAll, t } = params;
  const [pendingCloseAction, setPendingCloseAction] = useState<
    (() => void) | null
  >(null);
  const [saving, setSaving] = useState(false);

  const resetCloseState = useCallback(() => {
    setPendingCloseAction(null);
    setSaving(false);
  }, []);

  const requestClose = useCallback(
    (proceed: () => void) => {
      if (saving) return;
      if (dirty) {
        commitTextIfPresent();
        setPendingCloseAction(() => proceed);
        return;
      }
      resetAll();
      resetCloseState();
      proceed();
    },
    [commitTextIfPresent, dirty, resetAll, resetCloseState, saving],
  );

  const handleAddToChat = useCallback(async () => {
    if (saving || !options.imgRef.current) return;
    setSaving(true);
    try {
      const ok = await exportAndAppendToComposer({
        image: options.imgRef.current,
        overlaySvg: options.svgRef.current,
        title: options.title,
        includeAnnotations: dirty,
        t,
      });
      if (!ok) return;
      const after = pendingCloseAction ?? options.onCloseComplete;
      resetAll();
      resetCloseState();
      after();
    } finally {
      setSaving(false);
    }
  }, [
    dirty,
    options,
    pendingCloseAction,
    resetAll,
    resetCloseState,
    saving,
    t,
  ]);

  return {
    saving,
    pendingDiscard: pendingCloseAction !== null,
    resetCloseState,
    keepEditing: () => setPendingCloseAction(null),
    discardAndClose: () => {
      const proceed = pendingCloseAction ?? options.onCloseComplete;
      resetAll();
      resetCloseState();
      proceed();
    },
    requestClose,
    handleAddToChat,
  };
}

// Coordinates annotation state, history, close guarding, and composite PNG insertion into the composer.
export function useImageAnnotationEditor(
  options: UseImageAnnotationEditorOptions,
) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(Boolean(options.defaultEditing));
  const [tool, setTool] = useState<AnnotationTool>("pen");
  const [color, setColor] = useState<string>(DEFAULT_ANNOTATION_COLOR);
  const textInputRef = useRef<HTMLInputElement | null>(null);
  const ctrl = useAnnotationHistoryController();

  useEffect(() => {
    if (ctrl.textDraft?.id) {
      textInputRef.current?.focus();
    }
  }, [ctrl.textDraft?.id]);

  const resetCore = useCallback(() => {
    setEditing(Boolean(options.defaultEditing));
    setTool("pen");
    ctrl.resetHistory();
  }, [ctrl.resetHistory, options.defaultEditing]);

  const closeSave = useAnnotationCloseAndSave({
    options,
    dirty: ctrl.dirty,
    commitTextIfPresent: ctrl.commitTextIfPresent,
    resetAll: resetCore,
    t,
  });

  const resetAll = useCallback(() => {
    resetCore();
    closeSave.resetCloseState();
  }, [closeSave.resetCloseState, resetCore]);

  useEffect(() => {
    void options.resetKey;
    resetAll();
  }, [options.resetKey, resetAll]);

  const handleDialogKeyDown = createAnnotationKeyDownHandler({
    enabled: options.open && editing,
    disabled: closeSave.saving || closeSave.pendingDiscard,
    selectedId: ctrl.selectedId,
    onUndo: ctrl.undo,
    onRedo: ctrl.redo,
    onDeleteSelected: ctrl.deleteSelected,
  });

  const pointer = useAnnotationPointerHandlers({
    editing,
    tool,
    color,
    disabled: closeSave.saving || closeSave.pendingDiscard,
    naturalSize: options.naturalSize,
    present: ctrl.history.present,
    pendingTextCount: ctrl.textDraft?.text?.trim() ? 1 : 0,
    setTextDraft: ctrl.setTextDraft,
    setSelectedId: ctrl.setSelectedId,
    setDraft: ctrl.setDraft,
    commitAnnotations: ctrl.commitAnnotations,
    commitTextIfPresent: ctrl.commitTextIfPresent,
    onLimitReached: () =>
      appToast.info(
        t("imageAnnotation.limitReached", { max: MAX_IMAGE_ANNOTATIONS }),
      ),
  });

  return {
    editing,
    toggleEditing: () => {
      ctrl.commitTextIfPresent();
      ctrl.setSelectedId(null);
      setEditing((prev) => !prev);
    },
    tool,
    setTool: (next: AnnotationTool) => {
      ctrl.commitTextIfPresent();
      ctrl.setSelectedId(null);
      setTool(next);
    },
    color,
    setColor,
    canUndo: ctrl.history.past.length > 0,
    canRedo: ctrl.history.future.length > 0,
    undo: ctrl.undo,
    redo: ctrl.redo,
    deleteSelected: ctrl.deleteSelected,
    displayedAnnotations: ctrl.displayedAnnotations,
    selectedId: ctrl.selectedId,
    dirty: ctrl.dirty,
    saving: closeSave.saving,
    textDraftValue: ctrl.textDraft?.text ?? null,
    textInputRef,
    setTextDraftValue: (raw: string) =>
      ctrl.setTextDraft(
        ctrl.textDraft
          ? { ...ctrl.textDraft, text: clampAnnotationText(raw) }
          : null,
      ),
    commitTextDraft: ctrl.commitTextIfPresent,
    cancelTextDraft: () => ctrl.setTextDraft(null),
    pendingDiscard: closeSave.pendingDiscard,
    keepEditing: closeSave.keepEditing,
    discardAndClose: closeSave.discardAndClose,
    requestClose: closeSave.requestClose,
    handleAddToChat: closeSave.handleAddToChat,
    draggingAnnotation: pointer.draggingAnnotation,
    handlePointerDown: pointer.handlePointerDown,
    handlePointerMove: pointer.handlePointerMove,
    handlePointerEnd: pointer.handlePointerEnd,
    handleDialogKeyDown,
  };
}
