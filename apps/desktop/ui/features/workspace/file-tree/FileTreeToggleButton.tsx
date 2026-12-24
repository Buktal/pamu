/**
 * Shared icon button with tooltip for collapsing or expanding the workspace file tree panel.
 * Reused across both the empty preview state and the active file breadcrumb header.
 */
import { PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";

export interface FileTreeToggleButtonProps {
  collapsed: boolean;
  onToggle: () => void;
}

// Renders the square icon toggle button for collapsing or expanding the workspace file tree.
export function FileTreeToggleButton({
  collapsed,
  onToggle,
}: FileTreeToggleButtonProps) {
  const { t } = useTranslation();
  const label = collapsed
    ? t("files.expandFileTree")
    : t("files.collapseFileTree");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            data-testid="workspace-files-toggle-tree"
            aria-label={label}
            aria-pressed={collapsed}
            onClick={onToggle}
            className="shrink-0 text-muted-foreground"
          />
        }
      >
        {collapsed ? <PanelLeftOpen /> : <PanelLeftClose />}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}
