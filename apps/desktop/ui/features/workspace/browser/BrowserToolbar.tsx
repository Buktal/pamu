/**
 * Compact browser navigation toolbar with IME-safe URL input, history/reload actions,
 * element-picker toggle, and system-browser handoff.
 */
import {
  ArrowLeft,
  ArrowRight,
  ExternalLink,
  MousePointerClick,
  RotateCw,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";

export interface BrowserToolbarProps {
  addressDraft: string;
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
}: BrowserToolbarProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="browser-toolbar"
      className="flex h-10 shrink-0 items-center gap-1 border-b border-border/50 px-2"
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
        <RotateCw className={isLoading ? "animate-spin" : undefined} />
      </ToolbarIconButton>

      <Input
        data-testid="browser-address-input"
        aria-label={t("browserPreview.addressAriaLabel")}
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
        className="h-7 min-w-0 flex-1 rounded-md border-input-border bg-input px-2.5 font-mono text-base"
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
      <ToolbarIconButton
        label={t("browserPreview.openInSystemBrowser")}
        disabled={!canInteractWithPage}
        onClick={onOpenExternal}
      >
        <ExternalLink />
      </ToolbarIconButton>
    </div>
  );
}
