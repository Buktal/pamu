/**
 * Compact browser navigation toolbar with IME-safe URL input, history/reload actions,
 * element-picker toggle, and system-browser handoff.
 */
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
} from "lucide-react";
import { useTranslation } from "react-i18next";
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
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";
import { isImeComposing } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

export interface BrowserToolbarProps {
  addressDraft: string;
  addressError?: boolean;
  canInteractWithPage: boolean;
  isLoading: boolean;
  isPickingElement: boolean;
  onAddressChange: (value: string) => void;
  onSubmitAddress: () => void;
  onResetAddress: () => void;
  onGoBack: () => void;
  onGoForward: () => void;
  onReload: () => void;
  onTogglePicker: () => void;
  onOpenExternal: () => void;
  onViewSource?: () => void;
  onRevealFile?: () => void;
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

// Renders the compact top control strip for one built-in browser preview tab.
export function BrowserToolbar({
  addressDraft,
  addressError = false,
  canInteractWithPage,
  isLoading,
  isPickingElement,
  onAddressChange,
  onSubmitAddress,
  onResetAddress,
  onGoBack,
  onGoForward,
  onReload,
  onTogglePicker,
  onOpenExternal,
  onViewSource,
  onRevealFile,
}: BrowserToolbarProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);

  return (
    <div
      data-testid="browser-toolbar"
      className="relative flex h-10 shrink-0 items-center gap-1 border-b border-border/50 px-2"
    >
      <ToolbarIconButton
        label={t("browserPreview.back")}
        disabled={!canInteractWithPage}
        onClick={onGoBack}
      >
        <ArrowLeft />
      </ToolbarIconButton>
      <ToolbarIconButton
        label={t("browserPreview.forward")}
        disabled={!canInteractWithPage}
        onClick={onGoForward}
      >
        <ArrowRight />
      </ToolbarIconButton>
      <ToolbarIconButton
        label={t("browserPreview.reload")}
        disabled={!canInteractWithPage}
        onClick={onReload}
      >
        <RotateCw />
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
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="browser-more-actions"
              aria-label={t("browserPreview.moreActions")}
              disabled={!canInteractWithPage && !onViewSource && !onRevealFile}
            />
          }
        >
          <MoreHorizontal />
        </DropdownMenuTrigger>
        <AppDropdownMenuContent align="end">
          {onViewSource && (
            <AppDropdownMenuItem
              data-testid="browser-action-view-source"
              onClick={onViewSource}
            >
              <Code2 />
              <span>{t("browserPreview.viewSource")}</span>
            </AppDropdownMenuItem>
          )}
          <AppDropdownMenuItem
            disabled={!canInteractWithPage}
            data-testid="browser-action-open-external"
            onClick={onOpenExternal}
          >
            <ExternalLink />
            <span>{t("browserPreview.openInSystemBrowser")}</span>
          </AppDropdownMenuItem>
          {onRevealFile && (
            <>
              <DropdownMenuSeparator />
              <AppDropdownMenuItem
                data-testid="browser-action-reveal-file"
                onClick={onRevealFile}
              >
                <FolderOpen />
                <span>{t(resolveRevealInFileManagerKey(platform))}</span>
              </AppDropdownMenuItem>
            </>
          )}
        </AppDropdownMenuContent>
      </DropdownMenu>
      {isLoading && (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 bottom-0 h-0.5 animate-pulse bg-primary/60 motion-reduce:animate-none"
        />
      )}
    </div>
  );
}
