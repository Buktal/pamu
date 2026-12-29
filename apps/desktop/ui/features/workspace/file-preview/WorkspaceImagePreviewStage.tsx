/**
 * Interactive right-pane raster image and sandboxed SVG preview stage that opens
 * the shared zoomable/annotatable `ImageLightboxDialog` on click or button action.
 */
import { Maximize2, Pencil } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { ImageLightboxDialog } from "@/components/image-preview";
import type { NaturalImageSize } from "@/components/image-preview/annotationGeometry";
import { formatFileByteSize } from "./filePreviewModel";

interface WorkspaceImagePreviewStageProps {
  kind: "image" | "svg";
  fileName: string;
  src: string;
  mimeType?: string;
  byteLength?: number;
  imageDimensions?: NaturalImageSize | null;
  onImageDimensionsChange?: (dims: NaturalImageSize) => void;
}

// Renders a clickable image/SVG stage paired with zoom/annotate actions and the shared lightbox.
export function WorkspaceImagePreviewStage({
  kind,
  fileName,
  src,
  mimeType,
  byteLength,
  imageDimensions = null,
  onImageDimensionsChange,
}: WorkspaceImagePreviewStageProps) {
  const { t } = useTranslation();
  const [lightboxMode, setLightboxMode] = useState<"view" | "annotate" | null>(
    null,
  );

  return (
    <div
      data-testid={
        kind === "image"
          ? "workspace-file-preview-image"
          : "workspace-file-preview-svg"
      }
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-panel p-6">
        <Pressable
          type="button"
          data-testid="workspace-image-preview-trigger"
          aria-label={t("imageAnnotation.openPreview")}
          onClick={() => setLightboxMode("view")}
          className="inline-flex max-h-full max-w-full cursor-zoom-in items-center justify-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {/* Security: always render SVG via sandboxed <img> base64 data URI, never inline DOM/HTML. */}
          <img
            src={src}
            alt={fileName}
            onLoad={(event) => {
              if (!onImageDimensionsChange) return;
              const img = event.currentTarget;
              if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                onImageDimensionsChange({
                  width: img.naturalWidth,
                  height: img.naturalHeight,
                });
              }
            }}
            className={
              kind === "svg"
                ? "max-h-full max-w-full rounded-lg border border-border-subtle bg-card p-4 object-contain"
                : "max-h-full max-w-full rounded-lg border border-border-subtle object-contain"
            }
          />
        </Pressable>
      </div>
      <footer className="flex h-8 shrink-0 items-center justify-between border-t border-border-subtle px-3 font-mono text-xs text-muted-foreground">
        <div className="flex items-center gap-1.5">
          <span>{mimeType ?? "image/svg+xml"}</span>
          {imageDimensions && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {imageDimensions.width} × {imageDimensions.height}
              </span>
            </>
          )}
          {typeof byteLength === "number" && (
            <>
              <span aria-hidden="true">·</span>
              <span className="tabular-nums">
                {formatFileByteSize(byteLength)}
              </span>
            </>
          )}
        </div>
        <div className="flex items-center gap-1 font-sans">
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="workspace-image-annotate-button"
            aria-label={t("imageAnnotation.annotate")}
            onClick={() => setLightboxMode("annotate")}
          >
            <Pencil className="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t("imageAnnotation.openPreview")}
            onClick={() => setLightboxMode("view")}
          >
            <Maximize2 className="size-3.5" />
          </Button>
        </div>
      </footer>
      <ImageLightboxDialog
        open={lightboxMode !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxMode(null);
        }}
        defaultEditing={lightboxMode === "annotate"}
        src={src}
        title={fileName}
      />
    </div>
  );
}
