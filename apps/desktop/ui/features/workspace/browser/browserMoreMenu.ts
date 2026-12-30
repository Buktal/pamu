/**
 * Single-source menu item assembly, zoom-adjusted logical anchor calculation, and action
 * dispatch shared by the right-pane browser toolbar's native OS popup menu and non-desktop fallback.
 */
import type {
  BrowserMoreMenuAction,
  BrowserMoreMenuItem,
  HostPlatform,
} from "@pamu/contracts";
import type { TFunction } from "i18next";
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";

export interface BrowserMoreMenuAnchor {
  readonly x: number;
  readonly y: number;
}

export interface BrowserMoreMenuHandlers {
  readonly onViewSource?: () => void;
  readonly onOpenExternal: () => void;
  readonly onRevealFile?: () => void;
}

const MENU_ANCHOR_VERTICAL_OFFSET_PX = 4;

// Builds the ordered, localized browser toolbar "more actions" menu items from live tab capabilities.
export function buildBrowserMoreMenuItems(params: {
  canInteractWithPage: boolean;
  hasViewSource: boolean;
  hasRevealFile: boolean;
  platform: HostPlatform;
  t: TFunction;
}): BrowserMoreMenuItem[] {
  const { canInteractWithPage, hasViewSource, hasRevealFile, platform, t } =
    params;
  const items: BrowserMoreMenuItem[] = [];
  if (hasViewSource) {
    items.push({
      action: "view_source",
      label: t("browserPreview.viewSource"),
      enabled: true,
      separatorBefore: false,
    });
  }
  items.push({
    action: "open_external",
    label: t("browserPreview.openInSystemBrowser"),
    enabled: canInteractWithPage,
    separatorBefore: false,
  });
  if (hasRevealFile) {
    items.push({
      action: "reveal_file",
      label: t(resolveRevealInFileManagerKey(platform)),
      enabled: true,
      separatorBefore: items.length > 0,
    });
  }
  return items;
}

// Converts the trigger button's CSS bounding rect into window-logical coordinates scaled by UI zoom.
export function computeBrowserMoreMenuAnchor(
  rect: Pick<DOMRectReadOnly, "left" | "bottom">,
  zoomFactor: number,
): BrowserMoreMenuAnchor {
  const scale = Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  return {
    x: rect.left * scale,
    y: (rect.bottom + MENU_ANCHOR_VERTICAL_OFFSET_PX) * scale,
  };
}

// Routes one selected `BrowserMoreMenuAction` to its corresponding toolbar callback.
export function dispatchBrowserMoreMenuAction(
  action: BrowserMoreMenuAction,
  handlers: BrowserMoreMenuHandlers,
): void {
  switch (action) {
    case "view_source":
      handlers.onViewSource?.();
      return;
    case "open_external":
      handlers.onOpenExternal();
      return;
    case "reveal_file":
      handlers.onRevealFile?.();
      return;
  }
}
