/**
 * Shared read-only detail dialog metadata fields and refresh controls
 * reused across Settings -> Skills and Settings -> Rules.
 */
import { cn } from "cn";
import { ExternalLink, RefreshCw } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import type { OpenExtensionFileTarget } from "./extensionFileOpener";

export interface ExtensionDetailFieldProps {
  label: string;
  value: string;
  mono?: boolean;
  className?: string;
}

// Displays one labeled metadata cell inside a Skill or Rule detail dialog.
export function ExtensionDetailField({
  label,
  value,
  mono = false,
  className,
}: ExtensionDetailFieldProps) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="text-sm font-medium text-foreground">{label}</div>
      <div
        className={cn(
          "mt-1 wrap-break-word text-sm text-subtle-foreground",
          mono && "break-all font-mono",
        )}
      >
        {value}
      </div>
    </div>
  );
}

export interface ExtensionDetailPathFieldProps {
  label: string;
  displayPath: string;
  openTarget: OpenExtensionFileTarget | null;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
}

// Displays a clickable semantic-link file path opening the original file in an external editor.
export function ExtensionDetailPathField({
  label,
  displayPath,
  openTarget,
  onOpenFile,
}: ExtensionDetailPathFieldProps) {
  const { t } = useTranslation();

  return (
    <div className="col-span-2 min-w-0">
      <div className="text-sm font-medium text-foreground">{label}</div>
      <div className="mt-1">
        {openTarget ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            aria-label={`${displayPath} - ${t("extensions.openInExternalApp")}`}
            title={t("extensions.openInExternalApp")}
            onClick={() => onOpenFile(openTarget)}
            className="inline-flex h-auto max-w-full items-baseline gap-1.5 px-0 py-0 text-left font-mono text-sm font-normal whitespace-normal break-all"
          >
            <span>{displayPath}</span>
            <ExternalLink className="relative top-px size-3 shrink-0" />
          </Button>
        ) : (
          <span className="break-all font-mono text-sm text-subtle-foreground">
            {displayPath}
          </span>
        )}
      </div>
    </div>
  );
}

export interface ExtensionsRefreshButtonProps {
  isFetching: boolean;
  testId: string;
  onRefresh: () => void;
  mode?: "icon" | "button";
}

// Renders the shared outline refresh control for resource group headers or empty search states.
export function ExtensionsRefreshButton({
  isFetching,
  testId,
  onRefresh,
  mode = "icon",
}: ExtensionsRefreshButtonProps) {
  const { t } = useTranslation();
  const icon = (
    <RefreshCw
      className={cn(
        "size-3.5",
        isFetching && "animate-spin motion-reduce:animate-none",
      )}
    />
  );

  if (mode === "button") {
    return (
      <Button
        type="button"
        variant="outline"
        size="lg"
        disabled={isFetching}
        data-testid={testId}
        onClick={onRefresh}
      >
        {icon}
        <span>{t("extensions.refresh")}</span>
      </Button>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="icon-lg"
            disabled={isFetching}
            aria-label={t("extensions.refresh")}
            data-testid={testId}
            onClick={onRefresh}
          />
        }
      >
        {icon}
      </TooltipTrigger>
      <AppTooltipContent>{t("extensions.refresh")}</AppTooltipContent>
    </Tooltip>
  );
}
