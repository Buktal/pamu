/**
 * Shared Base UI wrapper composing `ContextMenu`, `Tooltip`, `Pressable`, and `Mod+Click`
 * routing for clickable workspace links, inline-code file chips, and `@` reference chips.
 */
import type { ReactNode } from "react";
import { Pressable } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import type { MarkdownWorkspaceContextValue } from "./MarkdownWorkspaceContext";
import { WorkspaceTargetContextMenu } from "./WorkspaceLinkMenuItems";
import { openWorkspaceLinkTarget } from "./workspaceLinkOpener";

interface WorkspaceInteractiveTargetProps {
  ctx: MarkdownWorkspaceContextValue;
  target: WorkspaceMarkdownTarget;
  tooltipText: string;
  className?: string;
  dataAttrs?: Record<string, string>;
  children: ReactNode;
}

// Renders one clickable workspace file or directory trigger with tooltip and standard right-click menu.
export function WorkspaceInteractiveTarget({
  ctx,
  target,
  tooltipText,
  className,
  dataAttrs,
  children,
}: WorkspaceInteractiveTargetProps) {
  return (
    <ContextMenu>
      <Tooltip>
        <ContextMenuTrigger
          render={
            <TooltipTrigger
              render={
                <Pressable
                  type="button"
                  {...dataAttrs}
                  data-workspace-ref={target.relativePath}
                  onClick={(event) => {
                    event.preventDefault();
                    void openWorkspaceLinkTarget(ctx, target, {
                      preferExternalEditor: event.metaKey || event.ctrlKey,
                    });
                  }}
                  className={className}
                />
              }
            />
          }
        >
          {children}
        </ContextMenuTrigger>
        <AppTooltipContent side="top" className="max-w-md break-all font-mono">
          {tooltipText}
        </AppTooltipContent>
      </Tooltip>
      <WorkspaceTargetContextMenu ctx={ctx} target={target} />
    </ContextMenu>
  );
}
