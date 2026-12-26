/**
 * Controlled Markdown anchor router dispatching external URLs (`http(s)/mailto`),
 * same-message `#heading` anchors, and workspace-bounded local file/folder links.
 */
import { cn } from "cn";
import type { MouseEvent as ReactMouseEvent, ReactNode } from "react";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { MarkdownExternalLink } from "@/components/markdown/MarkdownExternalLink";
import { classifyExternalUrl } from "@/components/markdown/markdownSafety";
import { prefersReducedMotion } from "@/components/motion/reducedMotion";
import {
  resolveWorkspaceMarkdownTarget,
  slugifyMarkdownHeading,
} from "@/lib/markdown-links";
import {
  InsideMarkdownLinkContext,
  useMarkdownWorkspaceContext,
} from "./MarkdownWorkspaceContext";
import { WorkspaceInteractiveTarget } from "./WorkspaceInteractiveTarget";
import { formatWorkspaceLinkCopyPath } from "./workspaceLinkOpener";

interface MarkdownLinkProps {
  href?: string;
  children?: ReactNode;
  className?: string;
}

// Scrolls to the matching heading inside the enclosing Markdown root honoring reduced-motion preference.
function scrollToMarkdownHeading(
  event: ReactMouseEvent<HTMLElement>,
  rawHref: string,
): void {
  event.preventDefault();
  const rawSlug = rawHref.slice(1).trim();
  if (!rawSlug) return;
  let decodedSlug = rawSlug;
  try {
    decodedSlug = decodeURIComponent(rawSlug);
  } catch {
    decodedSlug = rawSlug;
  }
  const normalizedTarget = slugifyMarkdownHeading(decodedSlug);
  const root = event.currentTarget.closest("[data-markdown-content]");
  if (!root) return;
  const headings = root.querySelectorAll("h1,h2,h3,h4,h5,h6");
  for (const heading of headings) {
    const idAttr = heading.getAttribute("id") ?? "";
    const textSlug = slugifyMarkdownHeading(heading.textContent ?? "");
    if (
      idAttr === decodedSlug ||
      idAttr === `user-content-${decodedSlug}` ||
      (normalizedTarget && textSlug === normalizedTarget)
    ) {
      heading.scrollIntoView({
        behavior: prefersReducedMotion() ? "auto" : "smooth",
        block: "start",
      });
      return;
    }
  }
}

// Routes Markdown links across external URLs, heading fragments, workspace paths, and blocked spans.
export function MarkdownLink({ href, children, className }: MarkdownLinkProps) {
  const workspaceCtx = useMarkdownWorkspaceContext();
  const trimmed = typeof href === "string" ? href.trim() : "";

  if (trimmed && classifyExternalUrl(trimmed).kind === "allowed") {
    return (
      <MarkdownExternalLink href={trimmed} className={className}>
        <InsideMarkdownLinkContext.Provider value={true}>
          {children}
        </InsideMarkdownLinkContext.Provider>
      </MarkdownExternalLink>
    );
  }

  if (trimmed.startsWith("#") && trimmed.length > 1 && !/\s/.test(trimmed)) {
    return (
      <a
        href={trimmed}
        data-markdown-heading-link=""
        onClick={(event) => scrollToMarkdownHeading(event, trimmed)}
        className={cn(
          "break-words font-medium text-primary-surface-foreground no-underline decoration-dotted underline-offset-4 hover:underline focus-visible:rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <InsideMarkdownLinkContext.Provider value={true}>
          {children}
        </InsideMarkdownLinkContext.Provider>
      </a>
    );
  }

  if (workspaceCtx && trimmed) {
    const target = resolveWorkspaceMarkdownTarget(
      trimmed,
      workspaceCtx.executionPath,
      workspaceCtx.baseDir,
    );
    if (target) {
      const displayPath = formatWorkspaceLinkCopyPath(target);
      const iconKind = target.explicitDirectory ? "directory" : "file";
      return (
        <WorkspaceInteractiveTarget
          ctx={workspaceCtx}
          target={target}
          tooltipText={displayPath}
          dataAttrs={{ "data-markdown-file-link": "" }}
          className={cn(
            "inline max-w-full cursor-pointer items-baseline gap-1 rounded-sm align-baseline font-medium text-primary-surface-foreground decoration-dotted underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring select-text",
            className,
          )}
        >
          <WorkspaceFileIcon
            name={target.basename || target.relativePath}
            kind={iconKind}
            className="mr-1 inline-block size-3.5 shrink-0 align-[-0.15em]"
          />
          <InsideMarkdownLinkContext.Provider value={true}>
            {children}
          </InsideMarkdownLinkContext.Provider>
        </WorkspaceInteractiveTarget>
      );
    }
  }

  return (
    <span
      data-markdown-blocked-link=""
      className={cn("break-words text-muted-foreground", className)}
    >
      {children}
    </span>
  );
}
