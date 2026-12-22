/**
 * Reusable single-thread export trigger menu and action hook offering Markdown (`.md`) and JSON (`.json`) formats.
 * Used across the thread title bar, archived banner, sidebar, and archive management rows.
 */

import type { Thread } from "@pamu/contracts";
import { Download, FileCode2, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useThreadExport } from "./useThreadExport";

export { useThreadExport } from "./useThreadExport";

interface ThreadExportMenuProps {
  thread: Thread;
  variant?: "button" | "icon";
  label?: string;
  buttonVariant?: "outline" | "secondary" | "ghost";
  align?: "start" | "end";
  disabled?: boolean;
  testId?: string;
}

// Renders a compact dropdown button that exports one thread's complete history as Markdown or JSON.
export function ThreadExportMenu({
  thread,
  variant = "button",
  label,
  buttonVariant = "outline",
  align = "end",
  disabled = false,
  testId = "thread-export-trigger",
}: ThreadExportMenuProps) {
  const { t } = useTranslation();
  const { exportingThreadId, runExport } = useThreadExport();
  const busy = exportingThreadId === thread.id;
  const triggerLabel = label ?? t("export.action");

  const triggerButton =
    variant === "icon" ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  data-testid={testId}
                  variant="ghost"
                  size="icon-sm"
                  disabled={disabled || busy}
                  aria-label={triggerLabel}
                  className="text-muted-foreground"
                />
              }
            />
          }
        >
          {busy ? <Spinner /> : <Download />}
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-sm">{triggerLabel}</span>
        </TooltipContent>
      </Tooltip>
    ) : (
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            data-testid={testId}
            variant={buttonVariant}
            size="sm"
            disabled={disabled || busy}
            className="gap-1.5"
          />
        }
      >
        {busy ? <Spinner /> : <Download />}
        <span>{busy ? t("export.exporting") : triggerLabel}</span>
      </DropdownMenuTrigger>
    );

  return (
    <DropdownMenu>
      {triggerButton}
      <AppDropdownMenuContent
        align={align}
        side="bottom"
        sideOffset={4}
        className="w-48"
      >
        <DropdownMenuGroup>
          <AppDropdownMenuItem
            data-testid="export-format-markdown"
            disabled={busy}
            onClick={() => void runExport(thread, "markdown")}
            className="gap-2 px-2 py-1.5"
          >
            <FileText className="size-3.5 text-muted-foreground" />
            <span>{t("export.markdownOption")}</span>
          </AppDropdownMenuItem>
          <AppDropdownMenuItem
            data-testid="export-format-json"
            disabled={busy}
            onClick={() => void runExport(thread, "json")}
            className="gap-2 px-2 py-1.5"
          >
            <FileCode2 className="size-3.5 text-muted-foreground" />
            <span>{t("export.jsonOption")}</span>
          </AppDropdownMenuItem>
        </DropdownMenuGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
