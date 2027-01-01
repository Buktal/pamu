/**
 * Renders a `material-icon-theme` SVG icon for a workspace file or directory with Lucide fallback.
 * Lives in `components/file-icon/` so both `features/workspace-pane` and `features/git` consume it without cross-feature cycles.
 */

import type { WorkspaceReferenceKind } from "@pamu/contracts";
import { cn } from "cn";
import {
  File,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  Terminal,
} from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { useResolvedThemeMode } from "@/lib/theme";
import {
  ensureMaterialIconsLoaded,
  getMaterialIconsManifestVersion,
  resolveMaterialIconUrl,
  subscribeMaterialIconsManifest,
} from "./materialFileIcons";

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
  const manifestVersion = useSyncExternalStore(
    subscribeMaterialIconsManifest,
    getMaterialIconsManifestVersion,
    getMaterialIconsManifestVersion,
  );
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  useEffect(() => {
    if (manifestVersion === 0) {
      void ensureMaterialIconsLoaded().catch(() => {
        // Keep Lucide fallback if the icon manifest chunk cannot be loaded.
      });
    }
  }, [manifestVersion]);
  if (kind === "git_diff") {
    return (
      <FileDiff
        aria-hidden="true"
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }
  if (kind === "git_branch") {
    return (
      <GitBranch
        aria-hidden="true"
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }
  if (kind === "terminal") {
    return (
      <Terminal
        aria-hidden="true"
        className={cn("size-4 shrink-0 text-muted-foreground", className)}
      />
    );
  }

  const iconUrl =
    manifestVersion > 0
      ? resolveMaterialIconUrl({
          name,
          kind,
          expanded,
          themeMode,
        })
      : null;

  if (iconUrl && failedUrl !== iconUrl) {
    return (
      <img
        src={iconUrl}
        alt=""
        aria-hidden="true"
        draggable={false}
        onError={() => setFailedUrl(iconUrl)}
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
