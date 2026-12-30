/**
 * Top-level React render error boundary fallback keeping the desktop window calm and recoverable
 * when an unexpected rendering exception occurs inside the workbench tree.
 */
import { AlertTriangle, RotateCcw } from "lucide-react";
import type { FallbackProps } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WindowControls } from "@/components/shell-chrome";

// Renders a semantic-token recovery surface when the root React tree throws during render.
export function AppErrorFallback({ resetErrorBoundary }: FallbackProps) {
  const { t } = useTranslation();

  return (
    <main
      data-testid="app-error-boundary-fallback"
      className="relative flex min-h-screen w-full items-center justify-center bg-sidebar p-6 text-foreground"
    >
      <div
        data-tauri-drag-region
        className="absolute inset-x-0 top-0 flex h-12 items-center justify-end px-3"
      >
        <div data-tauri-drag-region className="h-full flex-1" />
        <WindowControls />
      </div>

      <section className="flex w-full max-w-md flex-col gap-6 rounded-xl border border-border-subtle bg-card p-6">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-destructive-surface text-destructive-surface-foreground">
            <AlertTriangle className="size-4" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-semibold text-foreground">
            {t("renderError.title")}
          </h1>
        </div>

        <p className="text-base leading-relaxed text-muted-foreground">
          {t("renderError.description")}
        </p>

        <div className="flex items-center justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={() => window.location.reload()}
          >
            {t("renderError.reloadWindow")}
          </Button>
          <Button
            type="button"
            onClick={() => {
              resetErrorBoundary();
            }}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            {t("renderError.retry")}
          </Button>
        </div>
      </section>
    </main>
  );
}
