/**
 * Full-composer frosted glass drag-and-drop overlay styled strictly with DESIGN.md semantic tokens.
 */
import { Upload } from "lucide-react";
import { useTranslation } from "react-i18next";

interface ComposerDropOverlayProps {
  visible: boolean;
}

// Renders a full-card frosted overlay when dragging OS files over the composer shell.
export function ComposerDropOverlay({ visible }: ComposerDropOverlayProps) {
  const { t } = useTranslation();
  if (!visible) return null;

  return (
    <div
      data-testid="composer-drop-overlay"
      aria-live="polite"
      className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-1.5 rounded-2xl border-2 border-dashed border-ring bg-drop-overlay backdrop-blur-sm transition-opacity"
    >
      <div className="flex size-9 items-center justify-center rounded-full bg-info-surface text-info-surface-foreground">
        <Upload className="size-4" />
      </div>
      <span className="text-ui-control font-medium text-foreground">
        {t("attachments.dropOverlayTitle")}
      </span>
      <span className="text-ui-xs text-muted-foreground">
        {t("attachments.dropOverlayHint")}
      </span>
    </div>
  );
}
