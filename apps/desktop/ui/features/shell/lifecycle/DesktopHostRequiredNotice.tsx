/**
 * Top-level bilingual notice rendered when the renderer opens outside the Tauri desktop WebView.
 * Uses only DESIGN.md semantic tokens and native typography without mounting the workbench or invoking IPC.
 */
import { Monitor } from "lucide-react";
import { useTranslation } from "react-i18next";

// Renders a calm, semantic-token desktop-only notice screen for plain browser tabs.
export function DesktopHostRequiredNotice() {
  const { t } = useTranslation();

  return (
    <main
      data-testid="desktop-host-required-notice"
      className="flex min-h-screen w-full items-center justify-center bg-sidebar p-6 text-foreground"
    >
      <section className="flex w-full max-w-md flex-col gap-6 rounded-xl border border-border-subtle bg-card p-6">
        <div className="flex items-center gap-3">
          <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-surface-recessed text-muted-foreground">
            <Monitor className="size-4" aria-hidden="true" />
          </div>
          <h1 className="text-xl font-semibold text-foreground">
            {t("desktopHost.title")}
          </h1>
        </div>

        <p className="text-base leading-relaxed text-muted-foreground">
          {t("desktopHost.description")}
        </p>

        {import.meta.env.DEV && (
          <div className="flex flex-col gap-1.5 rounded-lg bg-surface-recessed p-3.5">
            <span className="text-xs font-medium text-muted-foreground">
              {t("desktopHost.devHint")}
            </span>
            <code className="font-mono text-sm text-foreground">
              mise run tauri:dev
            </code>
          </div>
        )}
      </section>
    </main>
  );
}
