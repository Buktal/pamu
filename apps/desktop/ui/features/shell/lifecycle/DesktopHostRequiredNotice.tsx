/**
 * Top-level bilingual notice rendered when the renderer opens outside the Tauri desktop WebView.
 * Uses only DESIGN.md semantic tokens and `text-ui-*` typography without mounting the workbench or invoking IPC.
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
      <section className="flex w-full max-w-md flex-col gap-5 rounded-xl border border-border-subtle bg-card p-6">
        <div className="flex items-start gap-3">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-panel text-muted-foreground">
            <Monitor className="size-5" aria-hidden="true" />
          </div>
          <div className="flex min-w-0 flex-col gap-1">
            <p className="text-ui-xs font-medium tracking-wide text-subtle-foreground">
              {t("app.name")} · {t("desktopHost.eyebrow")}
            </p>
            <h1 className="text-ui-xl font-semibold text-foreground">
              {t("desktopHost.title")}
            </h1>
          </div>
        </div>

        <p className="text-ui-base leading-relaxed text-muted-foreground">
          {t("desktopHost.description")}
        </p>

        <div className="flex flex-col gap-1.5 rounded-lg border border-border-subtle bg-panel p-3.5">
          <span className="text-ui-xs font-medium text-muted-foreground">
            {t("desktopHost.devHint")}
          </span>
          <code className="font-mono text-ui-sm text-foreground">
            bun run tauri dev
          </code>
        </div>
      </section>
    </main>
  );
}
