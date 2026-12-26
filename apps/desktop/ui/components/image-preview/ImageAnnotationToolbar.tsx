/**
 * Floating annotation toolbar rail, inline text-entry popover, and unsaved-discard bar
 * rendered at 1x UI scale over the lightbox viewport without distorting on zoom/pan.
 */
import { MAX_IMAGE_ANNOTATION_TEXT_CHARS } from "@pamu/contracts";
import {
  ArrowUpRight,
  Circle,
  MousePointer2,
  Pencil,
  Redo2,
  Square,
  Type,
  Undo2,
} from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import {
  ANNOTATION_COLOR_SWATCHES,
  type AnnotationTool,
} from "./annotationGeometry";

const TOOL_ITEMS = [
  ["select", MousePointer2, "imageAnnotation.toolSelect"],
  ["pen", Pencil, "imageAnnotation.toolPen"],
  ["arrow", ArrowUpRight, "imageAnnotation.toolArrow"],
  ["rectangle", Square, "imageAnnotation.toolRectangle"],
  ["ellipse", Circle, "imageAnnotation.toolEllipse"],
  ["text", Type, "imageAnnotation.toolText"],
] as const;

interface ImageAnnotationToolbarProps {
  editing: boolean;
  tool: AnnotationTool;
  color: string;
  canUndo: boolean;
  canRedo: boolean;
  disabled: boolean;
  textDraftValue: string | null;
  textInputRef?: RefObject<HTMLInputElement | null>;
  pendingDiscard: boolean;
  canAddToChat: boolean;
  onToolChange: (tool: AnnotationTool) => void;
  onColorChange: (color: string) => void;
  onUndo: () => void;
  onRedo: () => void;
  onTextDraftChange: (value: string) => void;
  onCommitTextDraft: () => void;
  onCancelTextDraft: () => void;
  onKeepEditing: () => void;
  onDiscardAndClose: () => void;
  onSaveAndClose: () => void;
}

// Renders floating annotation controls, inline text entry, and unsaved-close confirmation overlays.
export function ImageAnnotationToolbar(props: ImageAnnotationToolbarProps) {
  const { t } = useTranslation();
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();

  return (
    <>
      {props.editing && (
        <div
          role="toolbar"
          aria-label={t("imageAnnotation.toolbarLabel")}
          data-testid="image-annotation-toolbar"
          onPointerDown={stop}
          onWheel={stop}
          onDoubleClick={stop}
          className="absolute left-4 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-xl border border-border bg-popover/95 p-1.5 shadow-md backdrop-blur-xs"
        >
          {TOOL_ITEMS.map(([id, Icon, labelKey]) => {
            const label = t(labelKey);
            const active = props.tool === id;
            return (
              <Button
                key={id}
                type="button"
                variant="ghost"
                size="icon-sm"
                data-annotation-tool={id}
                title={label}
                aria-label={label}
                aria-pressed={active}
                disabled={props.disabled}
                onClick={() => props.onToolChange(id)}
                className={
                  active
                    ? "bg-selected text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }
              >
                <Icon className="size-4" />
              </Button>
            );
          })}
          <div
            aria-hidden="true"
            className="my-0.5 h-px w-5 bg-border-subtle"
          />
          <fieldset
            aria-label={t("imageAnnotation.colorLabel")}
            className="m-0 flex flex-col items-center gap-1.5 border-0 p-0 py-0.5"
          >
            {ANNOTATION_COLOR_SWATCHES.map((swatch) => (
              <Pressable
                key={swatch}
                type="button"
                data-annotation-color={swatch}
                aria-label={t("imageAnnotation.colorOption", { color: swatch })}
                aria-pressed={props.color === swatch}
                disabled={props.disabled}
                onClick={() => props.onColorChange(swatch)}
                className={
                  props.color === swatch
                    ? "flex size-5 cursor-pointer items-center justify-center rounded-full ring-2 ring-ring ring-offset-1 ring-offset-popover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                    : "flex size-5 cursor-pointer items-center justify-center rounded-full opacity-80 transition-opacity hover:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                }
              >
                <span
                  className="size-3.5 rounded-full border border-border"
                  style={{ backgroundColor: swatch }}
                />
              </Pressable>
            ))}
          </fieldset>
          <div
            aria-hidden="true"
            className="my-0.5 h-px w-5 bg-border-subtle"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("imageAnnotation.undo")}
            title={t("imageAnnotation.undo")}
            disabled={props.disabled || !props.canUndo}
            onClick={props.onUndo}
          >
            <Undo2 className="size-4" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("imageAnnotation.redo")}
            title={t("imageAnnotation.redo")}
            disabled={props.disabled || !props.canRedo}
            onClick={props.onRedo}
          >
            <Redo2 className="size-4" />
          </Button>
        </div>
      )}
      {props.textDraftValue !== null && (
        <div
          role="dialog"
          aria-label={t("imageAnnotation.textPlaceholder")}
          data-testid="image-annotation-text-input-bar"
          onPointerDown={stop}
          onDoubleClick={stop}
          onKeyDown={stop}
          className="absolute top-4 left-1/2 z-30 flex max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-2 rounded-xl border border-border bg-popover p-2 shadow-md"
        >
          <Input
            ref={props.textInputRef}
            type="text"
            maxLength={MAX_IMAGE_ANNOTATION_TEXT_CHARS}
            aria-label={t("imageAnnotation.textPlaceholder")}
            placeholder={t("imageAnnotation.textPlaceholder")}
            value={props.textDraftValue}
            disabled={props.disabled}
            onChange={(e) => props.onTextDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e.nativeEvent)) return;
              if (e.key === "Enter") {
                e.preventDefault();
                props.onCommitTextDraft();
              } else if (e.key === "Escape") {
                e.preventDefault();
                props.onCancelTextDraft();
              }
            }}
            className="h-8 w-56 text-base"
          />
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={props.disabled}
            onClick={props.onCommitTextDraft}
          >
            {t("imageAnnotation.applyText")}
          </Button>
        </div>
      )}
      {props.pendingDiscard && (
        <div
          role="alertdialog"
          aria-label={t("imageAnnotation.unsavedTitle")}
          data-testid="image-annotation-discard-bar"
          onPointerDown={stop}
          onDoubleClick={stop}
          className="absolute bottom-4 left-1/2 z-30 flex max-w-[calc(100%-2rem)] -translate-x-1/2 flex-wrap items-center gap-2 rounded-xl border border-border bg-popover px-3.5 py-2.5 text-sm shadow-lg"
        >
          <span className="font-medium text-foreground">
            {t("imageAnnotation.unsavedTitle")}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={props.disabled}
            onClick={props.onKeepEditing}
          >
            {t("imageAnnotation.keepEditing")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={props.disabled}
            onClick={props.onDiscardAndClose}
          >
            {t("imageAnnotation.discard")}
          </Button>
          {props.canAddToChat && (
            <Button
              type="button"
              variant="default"
              size="xs"
              disabled={props.disabled}
              onClick={props.onSaveAndClose}
            >
              {t("imageAnnotation.addToChat")}
            </Button>
          )}
        </div>
      )}
    </>
  );
}
