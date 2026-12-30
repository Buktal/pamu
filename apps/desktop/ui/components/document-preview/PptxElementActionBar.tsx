/**
 * PPTX interactive element picking overlay and CJK-IME-safe inline note action bar.
 */
import { cn } from "cn";
import type { TFunction } from "i18next";
import { MessageSquarePlus, X } from "lucide-react";
import type { RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import type { PptxSlideElement } from "./pptxPreviewEngine";

// Formats a localized display label for a picked PPTX element type.
function resolveElementTypeLabel(
  nodeType: PptxSlideElement["nodeType"],
  t: TFunction,
): string {
  switch (nodeType) {
    case "picture":
      return t("documentPreview.elementTypePicture");
    case "chart":
      return t("documentPreview.elementTypeChart");
    case "table":
      return t("documentPreview.elementTypeTable");
    case "table-cell":
      return t("documentPreview.elementTypeTableCell");
    case "slide":
      return t("documentPreview.elementTypeSlide");
    default:
      return t("documentPreview.elementTypeShape");
  }
}

// Renders the interactive picking overlay box and CJK-IME-safe inline note bar for PPTX elements.
export function PptxPickOverlay({
  slideWidth,
  slideHeight,
  activeBox,
  selectedKey,
  onPointerMove,
  onClick,
}: {
  slideWidth: number;
  slideHeight: number;
  activeBox: PptxSlideElement | null;
  selectedKey: string | null;
  onPointerMove: (clientX: number, clientY: number, rect: DOMRect) => void;
  onClick: (clientX: number, clientY: number, rect: DOMRect) => void;
}) {
  const { t } = useTranslation();
  return (
    <Pressable
      type="button"
      data-testid="pptx-pick-overlay"
      aria-label={t("documentPreview.pickingHint")}
      onPointerMove={(e) =>
        onPointerMove(
          e.clientX,
          e.clientY,
          e.currentTarget.getBoundingClientRect(),
        )
      }
      onClick={(e) =>
        onClick(e.clientX, e.clientY, e.currentTarget.getBoundingClientRect())
      }
      className="absolute inset-0 cursor-crosshair bg-transparent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      {activeBox && (
        <div
          aria-hidden="true"
          style={{
            left: `${(activeBox.bounds.x / slideWidth) * 100}%`,
            top: `${(activeBox.bounds.y / slideHeight) * 100}%`,
            width: `${(activeBox.bounds.width / slideWidth) * 100}%`,
            height: `${(activeBox.bounds.height / slideHeight) * 100}%`,
          }}
          className={cn(
            "pointer-events-none absolute rounded-sm border-2",
            selectedKey === activeBox.key
              ? "border-primary bg-primary/10"
              : "border-ring bg-ring/10",
          )}
        />
      )}
    </Pressable>
  );
}

// Renders the inline note input and Add-to-chat confirmation bar for a picked PPTX element.
export function PptxElementActionBar({
  slideNumber,
  element,
  noteDraft,
  noteInputRef,
  onNoteChange,
  onConfirm,
  onClose,
}: {
  slideNumber: number;
  element: PptxSlideElement;
  noteDraft: string;
  noteInputRef: RefObject<HTMLInputElement | null>;
  onNoteChange: (val: string) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const typeLabel = resolveElementTypeLabel(element.nodeType, t);
  const label = t("documentPreview.elementSlideTypeLabel", {
    slide: slideNumber,
    type: typeLabel,
  });
  return (
    <div
      role="toolbar"
      data-testid="pptx-element-action-bar"
      aria-label={label}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !isImeComposing(e.nativeEvent)) {
          e.stopPropagation();
          onClose();
        }
      }}
      className="sticky bottom-2 z-20 mt-3 flex w-full max-w-xl items-center gap-2 rounded-xl border border-border bg-popover px-3 py-2 shadow-md"
    >
      <span className="shrink-0 text-xs font-medium text-muted-foreground">
        {label}
      </span>
      <Input
        ref={noteInputRef}
        value={noteDraft}
        aria-label={t("documentPreview.noteInputLabel")}
        placeholder={t("documentPreview.notePlaceholder")}
        onChange={(e) => onNoteChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || isImeComposing(e.nativeEvent)) return;
          e.preventDefault();
          onConfirm();
        }}
        className="h-7 min-w-0 flex-1 text-sm"
      />
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="pptx-element-add-to-chat"
        onClick={onConfirm}
      >
        <MessageSquarePlus className="size-3.5" />
        <span>{t("documentPreview.addToChat")}</span>
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label={t("documentPreview.closeBarAria")}
        onClick={onClose}
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
