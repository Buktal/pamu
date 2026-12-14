/**
 * Renders Windows/Linux desktop window controls (minimize, maximize/restore, close)
 * pinned to the top-right corner of whichever floating sheet sits on the rightmost edge.
 */
import { Copy, Minus, Square, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  closeWindow,
  isDesktopHost,
  minimizeWindow,
  subscribeWindowMaximized,
  toggleMaximizeWindow,
} from "@/agent/shell";
import { useSettingsStore } from "@/state";

// Renders custom Win/Linux window caption buttons synchronized with native maximize state.
export function WindowControls() {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [maximized, setMaximized] = useState(false);

  const isMac = platform === "macos";
  const showWindowControls = isDesktopHost() && !isMac;

  useEffect(() => {
    if (!showWindowControls) return;
    let active = true;
    let unlisten: (() => void) | null = null;
    void subscribeWindowMaximized((next) => {
      if (active) setMaximized(next);
    })
      .then((dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, [showWindowControls]);

  if (!showWindowControls) return null;

  return (
    <div
      data-testid="window-controls"
      className="ml-1 flex shrink-0 items-center gap-0.5"
    >
      <button
        type="button"
        aria-label={t("titlebar.minimize")}
        onClick={() => void minimizeWindow().catch(() => {})}
        className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <Minus className="size-3.5" />
      </button>
      <button
        type="button"
        aria-label={maximized ? t("titlebar.restore") : t("titlebar.maximize")}
        onClick={() =>
          void toggleMaximizeWindow()
            .then(setMaximized)
            .catch(() => {})
        }
        className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {maximized ? (
          <Copy className="size-3" />
        ) : (
          <Square className="size-3" />
        )}
      </button>
      <button
        type="button"
        aria-label={t("titlebar.close")}
        onClick={() => void closeWindow().catch(() => {})}
        className="inline-flex size-8 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-destructive hover:text-destructive-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );
}
