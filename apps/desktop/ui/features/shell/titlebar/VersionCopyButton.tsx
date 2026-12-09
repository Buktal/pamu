/**
 * Clickable version control with one-click clipboard copy and visual confirmation.
 * Displays `v{version}` in monospace tabular numerals, copies bare `{version}`, and avoids stage badges.
 */
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { cn } from "@/lib/utils";

export interface VersionCopyButtonProps {
  version: string;
  className?: string;
  testId?: string;
}

// Normalizes a version string by trimming and stripping any leading `v` prefix.
function normalizeBareVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

// Renders a monospace version button that copies the bare SemVer string with transient check feedback.
export function VersionCopyButton({
  version,
  className,
  testId = "version-copy-button",
}: VersionCopyButtonProps) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
  const bareVersion = normalizeBareVersion(version);
  const displayVersion = `v${bareVersion}`;
  const tooltipLabel = copied
    ? t("about.versionCopied")
    : t("about.copyVersionTooltip");

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid={testId}
            aria-label={t("about.copyVersionAria", { version: bareVersion })}
            onClick={() => void copyText(bareVersion)}
            className={cn(
              "gap-1.5 px-1.5 font-mono text-ui-sm font-normal tabular-nums text-foreground",
              className,
            )}
          />
        }
      >
        <span>{displayVersion}</span>
        {copied ? (
          <Check className="shrink-0 text-success" aria-hidden="true" />
        ) : (
          <Copy className="shrink-0 text-muted-foreground" aria-hidden="true" />
        )}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <span className="text-ui-sm">{tooltipLabel}</span>
      </TooltipContent>
    </Tooltip>
  );
}
