/**
 * Reusable single-thread export trigger menu offering Markdown (`.md`) and JSON (`.json`) formats.
 * Used on archived banners and read-only recovery surfaces.
 */

import type { Thread } from "@pamu/contracts";
import { Download, FileCode2, FileText } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { AppSpinner } from "@/components/Spinner";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useThreadExport } from "./useThreadExport";

interface ThreadExportMenuProps {
  thread: Thread;
  label?: string;
  buttonVariant?: "outline" | "secondary" | "ghost";
  align?: "start" | "end";
  disabled?: boolean;
  testId?: string;
}

// Renders a compact dropdown button that exports one thread's complete history as Markdown or JSON.
export function ThreadExportMenu({
  thread,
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

  return (
    <DropdownMenu>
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
        {busy ? <AppSpinner /> : <Download />}
        <span>{busy ? t("export.exporting") : triggerLabel}</span>
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align={align} side="bottom" sideOffset={4}>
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
