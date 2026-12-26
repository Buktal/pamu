/**
 * Renders allowlisted Markdown links with localhost-aware routing (local dev servers open inside
 * the built-in right-pane browser; public URLs open in the OS browser) plus a right-click context
 * menu offering both targets and link copy. Non-allowlisted protocols render as inert text.
 */

import { cn } from "cn";
import { Check, Copy, ExternalLink, Globe } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Pressable } from "@/components/Button";
import {
  AppContextMenuContent,
  AppContextMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  ContextMenu,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  isTauriBundleUrl,
  resolveExternalLinkOpenTarget,
} from "@/lib/browser-preview";
import { useCopyFeedback } from "@/lib/clipboard";
import { appToast, useLayoutStore } from "@/state";
import { classifyExternalUrl } from "./markdownSafety";

interface MarkdownExternalLinkProps {
  href?: string;
  children?: ReactNode;
  className?: string;
}

// Opens a validated URL in either the right-pane browser or the OS default browser.
function openExternalTarget(
  url: string,
  target: "browser-pane" | "system-browser",
): void {
  if (target === "browser-pane") {
    useLayoutStore.getState().openBrowserTab({ url });
    return;
  }
  void openExternalUrl(url).catch((error) => {
    appToast.errorFromUnknown(error, "errors.openDocsFailed");
  });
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
  const canOpenInBrowserPane =
    /^https?:\/\//i.test(classified.url) && !isTauriBundleUrl(classified.url);
  const defaultTarget = canOpenInBrowserPane
    ? resolveExternalLinkOpenTarget(classified.url)
    : "system-browser";

  return (
    <span className="group/md-link inline-flex max-w-full items-baseline align-baseline">
      <ContextMenu>
        <ContextMenuTrigger
          render={
            <a
              href={classified.url}
              rel="noopener noreferrer"
              data-markdown-external-link=""
              data-link-open-target={defaultTarget}
              title={classified.url}
              onClick={(event) => {
                event.preventDefault();
                openExternalTarget(classified.url, defaultTarget);
              }}
              className={cn(
                "break-words font-medium text-info-surface-foreground no-underline decoration-dotted underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                className,
              )}
            />
          }
        >
          {children}
        </ContextMenuTrigger>
        <AppContextMenuContent>
          {canOpenInBrowserPane && (
            <AppContextMenuItem
              onClick={() => openExternalTarget(classified.url, "browser-pane")}
            >
              <Globe />
              <span>{t("markdown.openInBrowserPane")}</span>
            </AppContextMenuItem>
          )}
          <AppContextMenuItem
            onClick={() => openExternalTarget(classified.url, "system-browser")}
          >
            <ExternalLink />
            <span>{t("markdown.openInSystemBrowser")}</span>
          </AppContextMenuItem>
          <ContextMenuSeparator />
          <AppContextMenuItem onClick={() => void copyText(classified.url)}>
            <Copy />
            <span>{copyLabel}</span>
          </AppContextMenuItem>
        </AppContextMenuContent>
      </ContextMenu>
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
