/**
 * Shared compact tooltipped copy icon button for Markdown code blocks, tables, and external image cards.
 */

import { cn } from "cn";
import { Check, Copy } from "lucide-react";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";

interface MarkdownCopyIconButtonProps {
  copied: boolean;
  label: string;
  onClick: () => void;
}

// Renders a compact icon-only copy button with tooltip feedback and semantic success state.
export function MarkdownCopyIconButton({
  copied,
  label,
  onClick,
}: MarkdownCopyIconButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            onClick={onClick}
            className={cn(
              "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
              copied && "text-success",
            )}
          />
        }
      >
        {copied ? (
          <Check className="size-3.5" />
        ) : (
          <Copy className="size-3.5" />
        )}
      </TooltipTrigger>
      <AppTooltipContent side="top">{label}</AppTooltipContent>
    </Tooltip>
  );
}
