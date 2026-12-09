/**
 * Renders a `material-icon-theme` SVG icon for a workspace file or directory with Lucide fallback.
 * Lives in `components/file-icon/` so both `features/workspace-pane` and `features/git` consume it without cross-feature cycles.
 */

import type { WorkspaceReferenceKind } from "@pamu/contracts";
import { File, Folder, FolderOpen } from "lucide-react";
import { useResolvedThemeMode } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { useMaterialFileIconUrl } from "./materialFileIcons";

export interface WorkspaceFileIconProps {
  name: string;
  kind: WorkspaceReferenceKind;
  expanded?: boolean;
  className?: string;
}

// Renders the resolved Material Icon SVG when loaded, falling back to monochrome Lucide file/folder icons.
export function WorkspaceFileIcon({
  name,
  kind,
  expanded = false,
  className,
}: WorkspaceFileIconProps) {
  const themeMode = useResolvedThemeMode();
  const iconUrl = useMaterialFileIconUrl({
    name,
    kind,
    expanded,
    themeMode,
  });

  if (iconUrl) {
    return (
      <img
        src={iconUrl}
        alt=""
        aria-hidden="true"
        draggable={false}
        className={cn("size-4 shrink-0 select-none object-contain", className)}
      />
    );
  }

  if (kind === "directory") {
    const FolderIcon = expanded ? FolderOpen : Folder;
    return (
      <FolderIcon
        aria-hidden="true"
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }

  return (
    <File
      aria-hidden="true"
      className={cn("size-4 shrink-0 text-muted-foreground", className)}
    />
  );
}
