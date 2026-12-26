/**
 * Renders allowlisted Markdown links as controlled external triggers (host browser opener + copy link)
 * and downgrades non-allowlisted protocols to inert plain text.
 */

import { cn } from "cn";
import { Check, Copy } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { useCopyFeedback } from "@/lib/clipboard";
import { appToast } from "@/state";
import { classifyExternalUrl } from "./markdownSafety";

interface MarkdownExternalLinkProps {
  href?: string;
  children?: ReactNode;
  className?: string;
}

// Renders an allowlisted external link or downgrades unsafe protocols into non-clickable plain text.
export function MarkdownExternalLink({
  href,
  children,
  className,
}: MarkdownExternalLinkProps) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
  const classified = classifyExternalUrl(href);

  if (classified.kind === "blocked") {
    return (
      <span
        data-markdown-blocked-link=""
        className={cn("text-foreground", className)}
      >
        {children}
      </span>
    );
  }

  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyLink");

  return (
    <span className="group/md-link inline-flex max-w-full items-baseline align-baseline">
      <a
        href={classified.url}
        rel="noopener noreferrer"
        data-markdown-external-link=""
        title={classified.url}
        onClick={(event) => {
          event.preventDefault();
          void openExternalUrl(classified.url).catch((error) => {
            appToast.errorFromUnknown(error, "errors.openDocsFailed");
          });
        }}
        className={cn(
          "break-words font-medium text-info-surface-foreground no-underline decoration-dotted underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        {children}
      </a>
      <Tooltip>
        <TooltipTrigger
          render={
            <Pressable
              type="button"
              aria-label={copyLabel}
              onClick={() => void copyText(classified.url)}
              className={cn(
                "inline-flex size-6 w-0 shrink-0 translate-y-1 items-center justify-center overflow-hidden rounded-sm text-subtle-foreground opacity-0 transition-[opacity,width,margin] group-hover/md-link:ml-0.5 group-hover/md-link:w-6 group-hover/md-link:opacity-100 hover:bg-surface-hover hover:text-foreground focus-visible:ml-0.5 focus-visible:w-6 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                copied && "ml-0.5 w-6 opacity-100 text-success",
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
        <AppTooltipContent side="top">{copyLabel}</AppTooltipContent>
      </Tooltip>
    </span>
  );
}
