/**
 * Renders Windows/Linux desktop window controls (minimize, maximize/restore, close)
 * pinned to the top-right corner of whichever floating sheet sits on the rightmost edge.
 */
import { Minus, X } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  closeWindow,
  isDesktopHost,
  minimizeWindow,
  subscribeWindowMaximized,
  toggleMaximizeWindow,
} from "@/agent/shell";
import { Button } from "@/components/Button";
import { WindowMaximizeIcon, WindowRestoreIcon } from "@/components/icons";
import { appToast, useDraftStore, useSettingsStore } from "@/state";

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
      .catch((error) => {
        if (active) {
          appToast.errorFromUnknown(error, "errors.windowControlFailed");
        }
      });
    return () => {
      active = false;
      unlisten?.();
    };
  }, [showWindowControls]);

  if (!showWindowControls) return null;

  return (
    <div
      data-testid="window-controls"
      className="flex shrink-0 items-center gap-0.5"
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        aria-label={t("titlebar.minimize")}
        onClick={() =>
          void minimizeWindow().catch((error) => {
            appToast.errorFromUnknown(error, "errors.windowControlFailed");
          })
        }
        className="text-foreground hover:bg-hover hover:text-foreground"
      >
        <Minus className="size-4" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        aria-label={maximized ? t("titlebar.restore") : t("titlebar.maximize")}
        onClick={() =>
          void toggleMaximizeWindow()
            .then(setMaximized)
            .catch((error) => {
              appToast.errorFromUnknown(error, "errors.windowControlFailed");
            })
        }
        className="text-foreground hover:bg-hover hover:text-foreground"
      >
        {maximized ? (
          <WindowRestoreIcon className="size-4" />
        ) : (
          <WindowMaximizeIcon className="size-4" />
        )}
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        aria-label={t("titlebar.close")}
        onClick={() => {
          void useDraftStore
            .getState()
            .flushAllPendingDrafts()
            .finally(() => {
              void closeWindow().catch((error) => {
                appToast.errorFromUnknown(error, "errors.windowControlFailed");
              });
            });
        }}
        className="text-foreground hover:bg-destructive hover:text-destructive-foreground"
      >
        <X className="size-4" />
      </Button>
    </div>
  );
}
