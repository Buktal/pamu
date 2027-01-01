/**
 * Compact browser navigation toolbar with IME-safe URL input, history/reload actions,
 * element-picker toggle, and native-safe "more actions" menu.
 */
import type {
  BrowserMoreMenuAction,
  BrowserMoreMenuItem,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  ArrowLeft,
  ArrowRight,
  Code2,
  ExternalLink,
  FolderOpen,
  MoreHorizontal,
  MousePointerClick,
  RotateCw,
  X,
} from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";
import {
  type BrowserMoreMenuAnchor,
  buildBrowserMoreMenuItems,
  computeBrowserMoreMenuAnchor,
  dispatchBrowserMoreMenuAction,
} from "./browserMoreMenu";

export interface BrowserToolbarProps {
  addressDraft: string;
  addressError?: boolean;
  canInteractWithPage: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  isPickingElement: boolean;
  onAddressChange: (value: string) => void;
  onSubmitAddress: () => void;
  onResetAddress: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onStop: () => void;
  onTogglePicker: () => void;
  onOpenExternal: () => void;
  onViewSource?: () => void;
  onRevealFile?: () => void;
  onOpenNativeMoreMenu?: (
    anchor: BrowserMoreMenuAnchor,
    items: BrowserMoreMenuItem[],
  ) => void;
}

const MENU_ITEM_TEST_IDS: Record<BrowserMoreMenuAction, string> = {
  view_source: "browser-action-view-source",
  open_external: "browser-action-open-external",
  reveal_file: "browser-action-reveal-file",
};

// Renders the matching Lucide icon for one browser toolbar "more actions" item.
function MoreMenuItemIcon({ action }: { action: BrowserMoreMenuAction }) {
  switch (action) {
    case "view_source":
      return <Code2 />;
    case "open_external":
      return <ExternalLink />;
    case "reveal_file":
      return <FolderOpen />;
  }
}

// Renders one tooltip-wrapped square toolbar button matching the right-pane header density.
function ToolbarIconButton({
  label,
  disabled,
  pressed,
  testId,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  pressed?: boolean;
  testId?: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant={pressed ? "secondary" : "ghost"}
            size="icon-sm"
            data-testid={testId}
            aria-label={label}
            aria-pressed={pressed}
            disabled={disabled}
            onClick={onClick}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders the three-dots trigger as a native OS popup menu in desktop mode or a styled fallback menu otherwise.
function BrowserMoreActionsButton({
  label,
  disabled,
  items,
  zoomFactor,
  onOpenNativeMoreMenu,
  onSelectAction,
}: {
  label: string;
  disabled: boolean;
  items: BrowserMoreMenuItem[];
  zoomFactor: number;
  onOpenNativeMoreMenu?: (
    anchor: BrowserMoreMenuAnchor,
    items: BrowserMoreMenuItem[],
  ) => void;
  onSelectAction: (action: BrowserMoreMenuAction) => void;
}) {
  if (isDesktopHost() && onOpenNativeMoreMenu) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="browser-more-actions"
              data-menu-mode="native"
              aria-label={label}
              aria-haspopup="menu"
              disabled={disabled}
              onClick={(event) => {
                const anchor = computeBrowserMoreMenuAnchor(
                  event.currentTarget.getBoundingClientRect(),
                  zoomFactor,
                );
                onOpenNativeMoreMenu(anchor, items);
              }}
            />
          }
        >
          <MoreHorizontal />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{label}</span>
        </AppTooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="browser-more-actions"
                  data-menu-mode="dom"
                  aria-label={label}
                  disabled={disabled}
                />
              }
            />
          }
        >
          <MoreHorizontal />
        </TooltipTrigger>
        <AppTooltipContent side="bottom">
          <span className="text-sm">{label}</span>
        </AppTooltipContent>
      </Tooltip>
      <AppDropdownMenuContent align="end" sideOffset={4}>
        {items.map((item) => (
          <Fragment key={item.action}>
            {item.separatorBefore && <DropdownMenuSeparator />}
            <AppDropdownMenuItem
              disabled={!item.enabled}
              data-testid={MENU_ITEM_TEST_IDS[item.action]}
              onClick={() => onSelectAction(item.action)}
            >
              <MoreMenuItemIcon action={item.action} />
              <span>{item.label}</span>
            </AppDropdownMenuItem>
          </Fragment>
        ))}
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders the compact top control strip for one built-in browser preview tab.
export function BrowserToolbar({
  addressDraft,
  addressError = false,
  canInteractWithPage,
  canGoBack,
  canGoForward,
  isLoading,
  isPickingElement,
  onAddressChange,
  onSubmitAddress,
  onResetAddress,
  onGoBack,
  onGoForward,
  onReload,
  onStop,
  onTogglePicker,
  onOpenExternal,
  onViewSource,
  onRevealFile,
  onOpenNativeMoreMenu,
}: BrowserToolbarProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const zoomPercent = useSettingsStore((state) => state.settings.uiZoomPercent);
  const zoomFactor = (zoomPercent > 0 ? zoomPercent : 100) / 100;
  const moreMenuItems = buildBrowserMoreMenuItems({
    canInteractWithPage,
    hasViewSource: Boolean(onViewSource),
    hasRevealFile: Boolean(onRevealFile),
    platform,
    t,
  });
  const moreMenuDisabled =
    !canInteractWithPage && !onViewSource && !onRevealFile;

  return (
    <div
      data-testid="browser-toolbar"
      className="relative flex h-10 shrink-0 items-center gap-1 border-b border-border/50 px-2"
    >
      <ToolbarIconButton
        label={t("browserPreview.back")}
        testId="browser-back"
        disabled={!canInteractWithPage || !canGoBack}
        onClick={onGoBack}
      >
        <ArrowLeft />
      </ToolbarIconButton>
      <ToolbarIconButton
        label={t("browserPreview.forward")}
        testId="browser-forward"
        disabled={!canInteractWithPage || !canGoForward}
        onClick={onGoForward}
      >
        <ArrowRight />
      </ToolbarIconButton>
      <ToolbarIconButton
        label={
          isLoading ? t("browserPreview.stop") : t("browserPreview.reload")
        }
        testId={isLoading ? "browser-stop" : "browser-reload"}
        disabled={!canInteractWithPage}
        onClick={isLoading ? onStop : onReload}
      >
        {isLoading ? <X /> : <RotateCw />}
      </ToolbarIconButton>

      <Input
        data-testid="browser-address-input"
        aria-label={t("browserPreview.addressAriaLabel")}
        aria-invalid={addressError}
        value={addressDraft}
        spellCheck={false}
        autoComplete="off"
        placeholder={t("browserPreview.addressPlaceholder")}
        onChange={(event) => onAddressChange(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event.nativeEvent)) return;
          if (event.key === "Enter") {
            event.preventDefault();
            onSubmitAddress();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onResetAddress();
          }
        }}
        className={cn(
          "h-7 min-w-0 flex-1 rounded-md bg-input px-2.5 font-mono text-sm",
          addressError
            ? "border-destructive focus-visible:ring-destructive"
            : "border-input-border",
        )}
      />

      <ToolbarIconButton
        label={
          isPickingElement
            ? t("browserPreview.cancelPickElement")
            : t("browserPreview.pickElement")
        }
        testId="browser-element-picker-toggle"
        disabled={!canInteractWithPage}
        pressed={isPickingElement}
        onClick={onTogglePicker}
      >
        <MousePointerClick />
      </ToolbarIconButton>
      <BrowserMoreActionsButton
        label={t("browserPreview.moreActions")}
        disabled={moreMenuDisabled}
        items={moreMenuItems}
        zoomFactor={zoomFactor}
        onOpenNativeMoreMenu={onOpenNativeMoreMenu}
        onSelectAction={(action) =>
          dispatchBrowserMoreMenuAction(action, {
            onViewSource,
            onOpenExternal,
            onRevealFile,
          })
        }
      />
      {isLoading && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 animate-pulse bg-primary/60 motion-reduce:animate-none"
        />
      )}
    </div>
  );
}
