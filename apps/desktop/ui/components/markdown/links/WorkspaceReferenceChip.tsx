/**
 * Clickable `@file` / `@folder` reference chip shared by persisted user message bubbles.
 * Opens files in the right-hand preview pane and reveals folders in the workspace file tree.
 */
import type { WorkspaceReference } from "@pamu/contracts";
import { cn } from "cn";
import type { ReactNode } from "react";
import { WorkspaceFileIcon } from "@/components/file-icon";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import { useMarkdownWorkspaceContext } from "./MarkdownWorkspaceContext";
import { WorkspaceInteractiveTarget } from "./WorkspaceInteractiveTarget";

interface WorkspaceReferenceChipProps {
  reference: WorkspaceReference;
  children?: ReactNode;
  className?: string;
}

const CHIP_CLASS =
  "inline-flex max-w-full items-center gap-1 rounded-md border border-ref-file-foreground/20 bg-ref-file px-1.5 py-0.5 text-xs font-medium text-ref-file-foreground";

// Renders an interactive workspace reference chip when bound to an execution root, or a static chip otherwise.
export function WorkspaceReferenceChip({
  reference,
  children,
  className,
}: WorkspaceReferenceChipProps) {
  const workspaceCtx = useMarkdownWorkspaceContext();

  if (!workspaceCtx) {
    return (
      <span
        title={reference.relativePath}
        data-testid="user-message-reference-chip"
        data-workspace-ref={reference.relativePath}
        className={cn(CHIP_CLASS, className)}
      >
        <WorkspaceFileIcon
          name={reference.label}
          kind={reference.kind}
          className="size-3.5 shrink-0"
        />
        <span className="truncate">{children}</span>
      </span>
    );
  }

  const target: WorkspaceMarkdownTarget = {
    relativePath: reference.relativePath,
    basename: reference.label,
    explicitDirectory: reference.kind === "directory",
  };

  return (
    <WorkspaceInteractiveTarget
      ctx={workspaceCtx}
      target={target}
      tooltipText={reference.relativePath}
      dataAttrs={{ "data-testid": "user-message-reference-chip" }}
      className={cn(
        CHIP_CLASS,
        "cursor-pointer transition-colors hover:border-ref-file-foreground/45 hover:bg-ref-file/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring select-text",
        className,
      )}
    >
      <WorkspaceFileIcon
        name={reference.label}
        kind={reference.kind}
        className="size-3.5 shrink-0"
      />
      <span className="truncate">{children}</span>
    </WorkspaceInteractiveTarget>
  );
}
