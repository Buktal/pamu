/**
 * Shared fullscreen image lightbox modal with bounded zoom (25%–400%), pointer drag panning,
 * toggleable vector annotation mode, natural-resolution composite PNG export to the active
 * composer, PNG clipboard copy (with URL fallback), and optional side-pane jump.
 */
import {
  Check,
  Copy,
  MessageSquarePlus,
  PanelRightOpen,
  Pencil,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  type CopyFeedbackController,
  createCopyFeedbackController,
} from "@/lib/clipboard";
import { useCanAppendImageToComposer } from "@/state";
import { copyLightboxImageToClipboard } from "./annotationExport";
import type { AnnotationTool, NaturalImageSize } from "./annotationGeometry";
import { ImageAnnotationSvgOverlay } from "./ImageAnnotationSvgOverlay";
import { ImageAnnotationToolbar } from "./ImageAnnotationToolbar";
import { useImageAnnotationEditor } from "./useImageAnnotationEditor";
import { ZoomableDialogShell } from "./ZoomableDialogShell";

export interface ImageLightboxDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  defaultEditing?: boolean;
  src: string | null;
  title?: string;
  onOpenInSidePane?: () => void;
}

// Computes viewport cursor class for the lightbox when annotation mode is active.
function resolveAnnotationCursor(
  editing: boolean,
  tool: AnnotationTool,
  draggingAnnotation: boolean,
): string | undefined {
  if (!editing) return undefined;
  if (tool === "text") return "cursor-text";
  if (tool !== "select") return "cursor-crosshair";
  return draggingAnnotation ? "cursor-grabbing" : undefined;
}

// Renders a zoomable, pannable, annotatable modal lightbox for images across Pamu.
export function ImageLightboxDialog({
  open,
  onOpenChange,
  defaultEditing = false,
  src,
  title,
  onOpenInSidePane,
}: ImageLightboxDialogProps) {
  const { t } = useTranslation();
  const imgRef = useRef<HTMLImageElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [dims, setDims] = useState<NaturalImageSize | null>(null);
  const [imageCopied, setImageCopied] = useState(false);
  const copyControllerRef = useRef<CopyFeedbackController | null>(null);
  const copyActionRef = useRef<() => Promise<boolean>>(async () => false);
  const canAppendToComposer = useCanAppendImageToComposer();
  const displayTitle =
    title?.trim() || t("markdown.externalImageFallbackTitle");
  const effectiveDims = dims ?? { width: 0, height: 0 };
  const editor = useImageAnnotationEditor({
    open: open && Boolean(src),
    resetKey: open ? (src ?? "open") : null,
    defaultEditing,
    title: displayTitle,
    naturalSize: effectiveDims,
    imgRef,
    svgRef,
    onCloseComplete: () => onOpenChange(false),
  });

  copyActionRef.current = () =>
    src
      ? copyLightboxImageToClipboard({
          image: imgRef.current,
          overlaySvg: svgRef.current,
          title: displayTitle,
          includeAnnotations: editor.dirty,
          fallbackSrc: src,
        })
      : Promise.resolve(false);

  useEffect(() => {
    const controller = createCopyFeedbackController({
      writeText: () => copyActionRef.current(),
      onCopiedChange: setImageCopied,
    });
    copyControllerRef.current = controller;
    return () => {
      controller.dispose();
      copyControllerRef.current = null;
    };
  }, []);

  useEffect(() => {
    void src;
    setDims(null);
    setImageCopied(false);
  }, [src]);

  const handleCopyImage = () => {
    if (!src) return;
    void copyControllerRef.current?.copy(src);
  };

  return (
    <ZoomableDialogShell
      open={open && Boolean(src)}
      onOpenChange={onOpenChange}
      onRequestClose={() => editor.requestClose(() => onOpenChange(false))}
      title={displayTitle}
      titleMeta={
        dims && (
          <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
            {dims.width} × {dims.height}
          </span>
        )
      }
      resetKey={open ? (src ?? "open") : null}
      viewportTestId="image-lightbox-viewport"
      panDisabled={
        editor.editing &&
        (editor.tool !== "select" || editor.draggingAnnotation)
      }
      panControlsDisabled={editor.draggingAnnotation || editor.pendingDiscard}
      onKeyDown={editor.handleDialogKeyDown}
      cursorClassName={resolveAnnotationCursor(
        editor.editing,
        editor.tool,
        editor.draggingAnnotation,
      )}
      viewportOverlay={
        <ImageAnnotationToolbar
          editing={editor.editing}
          tool={editor.tool}
          color={editor.color}
          canUndo={editor.canUndo}
          canRedo={editor.canRedo}
          hasSelection={Boolean(editor.selectedId)}
          disabled={editor.saving || effectiveDims.width <= 0}
          textDraftValue={editor.textDraftValue}
          textInputRef={editor.textInputRef}
          pendingDiscard={editor.pendingDiscard}
          canAddToChat={canAppendToComposer}
          onToolChange={editor.setTool}
          onColorChange={editor.setColor}
          onUndo={editor.undo}
          onRedo={editor.redo}
          onDeleteSelected={editor.deleteSelected}
          onTextDraftChange={editor.setTextDraftValue}
          onCommitTextDraft={editor.commitTextDraft}
          onCancelTextDraft={editor.cancelTextDraft}
          onKeepEditing={editor.keepEditing}
          onDiscardAndClose={editor.discardAndClose}
          onSaveAndClose={() => void editor.handleAddToChat()}
        />
      }
      toolbarActions={
        <>
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="image-lightbox-annotate-toggle"
                  aria-label={t("imageAnnotation.annotate")}
                  aria-pressed={editor.editing}
                  disabled={editor.saving || effectiveDims.width <= 0}
                  onClick={editor.toggleEditing}
                  className={
                    editor.editing ? "bg-selected text-foreground" : undefined
                  }
                />
              }
            >
              <Pencil className="size-4" />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("imageAnnotation.annotate")}</span>
            </AppTooltipContent>
          </Tooltip>
          {canAppendToComposer && (
            <Button
              type="button"
              variant={
                editor.dirty && !editor.pendingDiscard ? "default" : "ghost"
              }
              size={editor.dirty ? "sm" : "icon-sm"}
              data-testid="image-annotation-add-to-chat"
              aria-label={t("imageAnnotation.addToChat")}
              disabled={editor.saving || effectiveDims.width <= 0}
              onClick={() => void editor.handleAddToChat()}
              className={editor.dirty ? "gap-1.5" : undefined}
            >
              <MessageSquarePlus className="size-4" />
              {editor.dirty && <span>{t("imageAnnotation.addToChat")}</span>}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={
              imageCopied ? t("markdown.imageCopied") : t("markdown.copyImage")
            }
            onClick={handleCopyImage}
          >
            {imageCopied ? (
              <Check className="size-4 text-success" />
            ) : (
              <Copy className="size-4" />
            )}
          </Button>
          {onOpenInSidePane && (
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t("markdown.openInSidePane")}
              onClick={() =>
                editor.requestClose(() => {
                  onOpenChange(false);
                  onOpenInSidePane();
                })
              }
            >
              <PanelRightOpen className="size-4" />
            </Button>
          )}
        </>
      }
    >
      {src && (
        <div
          data-testid="image-lightbox-surface"
          onPointerDown={editor.handlePointerDown}
          onPointerMove={editor.handlePointerMove}
          onPointerUp={editor.handlePointerEnd}
          onPointerCancel={editor.handlePointerEnd}
          onLostPointerCapture={editor.handlePointerEnd}
          className="relative inline-flex max-h-full max-w-full items-center justify-center rounded-xs border border-border-subtle touch-none"
        >
          <img
            ref={imgRef}
            src={src}
            alt={displayTitle}
            draggable={false}
            onLoad={(e) => {
              const img = e.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                setDims({ width: img.naturalWidth, height: img.naturalHeight });
              }
            }}
            className="max-h-full max-w-full rounded-xs object-contain"
          />
          <ImageAnnotationSvgOverlay
            svgRef={svgRef}
            naturalSize={effectiveDims}
            annotations={editor.displayedAnnotations}
            selectedId={editor.selectedId}
            interactive={editor.editing}
          />
        </div>
      )}
    </ZoomableDialogShell>
  );
}
