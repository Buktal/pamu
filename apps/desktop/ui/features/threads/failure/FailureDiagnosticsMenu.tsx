/**
 * Shared diagnostics overflow menu (`Copy`, `Export diagnostic bundle`, `Report issue`)
 * reused across `TurnFailureCard` headers and `TurnFailureDetailModal` footers.
 */

import { Bug, Check, Copy, FileArchive, MoreHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

export interface FailureDiagnosticsMenuProps {
  copied: boolean;
  triggerVariant: "icon" | "labeled";
  align: "start" | "end";
  triggerTestId: string;
  copyTestId?: string;
  exportTestId?: string;
  reportTestId?: string;
  onCopyDiagnostics: () => void;
  onExportDiagnostics: () => void;
  onReportIssue: () => void;
}

// Renders the shared failure diagnostics dropdown menu as either a compact icon trigger or a labeled button.
export function FailureDiagnosticsMenu({
  copied,
  triggerVariant,
  align,
  triggerTestId,
  copyTestId,
  exportTestId,
  reportTestId,
  onCopyDiagnostics,
  onExportDiagnostics,
  onReportIssue,
}: FailureDiagnosticsMenuProps) {
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size={triggerVariant === "icon" ? "icon-sm" : "sm"}
            data-testid={triggerTestId}
            aria-label={t("thread.failureMoreActions")}
            className={
              triggerVariant === "icon"
                ? "shrink-0 text-muted-foreground hover:text-foreground"
                : "gap-1.5 text-muted-foreground hover:text-foreground"
            }
          />
        }
      >
        <MoreHorizontal />
        {triggerVariant === "labeled" && (
          <span>{t("thread.failureMoreActions")}</span>
        )}
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align={align}>
        <AppDropdownMenuItem
          data-testid={copyTestId}
          onClick={onCopyDiagnostics}
        >
          {copied ? <Check className="text-success" /> : <Copy />}
          <span>
            {copied
              ? t("thread.failureDiagnosticsCopied")
              : t("thread.failureCopyDiagnostics")}
          </span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem
          data-testid={exportTestId}
          onClick={onExportDiagnostics}
        >
          <FileArchive />
          <span>{t("thread.failureExportDiagnostics")}</span>
        </AppDropdownMenuItem>
        <AppDropdownMenuItem data-testid={reportTestId} onClick={onReportIssue}>
          <Bug />
          <span>{t("thread.failureReportIssue")}</span>
        </AppDropdownMenuItem>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
