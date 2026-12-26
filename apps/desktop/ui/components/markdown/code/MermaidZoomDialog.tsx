/**
 * Fullscreen interactive pan/zoom modal for rendered Mermaid diagrams reusing `ZoomableDialogShell`.
 */
import { useTranslation } from "react-i18next";
import { ZoomableDialogShell } from "@/components/image-preview";
import { MarkdownCopyIconButton } from "@/components/markdown/MarkdownCopyIconButton";

interface MermaidZoomDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  svg: string | null;
  copied: boolean;
  onCopySource: () => void;
}

// Displays a sanitized Mermaid SVG inside a bounded zoomable and draggable fullscreen dialog.
export function MermaidZoomDialog({
  open,
  onOpenChange,
  svg,
  copied,
  onCopySource,
}: MermaidZoomDialogProps) {
  const { t } = useTranslation();

  return (
    <ZoomableDialogShell
      open={open && Boolean(svg)}
      onOpenChange={onOpenChange}
      title={t("markdown.expandDiagram")}
      resetKey={open ? (svg ?? "open") : null}
      viewportTestId="mermaid-zoom-viewport"
      viewportBgClassName="bg-background"
      dialogHeightClassName="h-[min(86dvh,52rem)]"
      toolbarActions={
        <MarkdownCopyIconButton
          copied={copied}
          label={copied ? t("markdown.copied") : t("markdown.copyCode")}
          onClick={onCopySource}
        />
      }
    >
      {svg && (
        <div
          className="[&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-h-[70dvh] [&_svg]:max-w-[82vw]"
          // Mermaid renders sanitized SVG under `securityLevel: "strict"`.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid strict-mode SVG output is explicitly sandboxed by Mermaid's built-in DOMPurify sanitizer.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      )}
    </ZoomableDialogShell>
  );
}
