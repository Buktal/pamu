/**
 * Clickable inline-code workspace file chip rendered for backticked paths (`src/app.ts:42`).
 * Supports plain left-click right-pane preview, Mod+Click external editor, and context menu.
 */
import { cn } from "cn";
import type { ReactNode } from "react";
import { WorkspaceFileIcon } from "@/components/file-icon";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import type { MarkdownWorkspaceContextValue } from "./MarkdownWorkspaceContext";
import { WorkspaceInteractiveTarget } from "./WorkspaceInteractiveTarget";
import { formatWorkspaceLinkCopyPath } from "./workspaceLinkOpener";

interface WorkspaceInlineCodeLinkProps {
  ctx: MarkdownWorkspaceContextValue;
  target: WorkspaceMarkdownTarget;
  className?: string;
  children?: ReactNode;
}

// Renders a compact interactive inline-code chip linking directly to a workspace file and line.
export function WorkspaceInlineCodeLink({
  ctx,
  target,
  className,
  children,
}: WorkspaceInlineCodeLinkProps) {
  return (
    <WorkspaceInteractiveTarget
      ctx={ctx}
      target={target}
      tooltipText={formatWorkspaceLinkCopyPath(target)}
      dataAttrs={{ "data-markdown-inline-file-link": "" }}
      className={cn(
        "mx-0.5 inline-flex max-w-full cursor-pointer items-center gap-1 rounded-md border border-border-subtle bg-markdown-inline-code/50 px-1.5 py-0.5 align-baseline font-mono text-sm text-foreground transition-colors hover:border-border-hover hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring select-text",
        className,
      )}
    >
      <WorkspaceFileIcon
        name={target.basename}
        kind={target.explicitDirectory ? "directory" : "file"}
        className="size-3.5 shrink-0"
      />
      <span className="truncate">{children}</span>
    </WorkspaceInteractiveTarget>
  );
}
