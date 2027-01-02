/**
 * Hoisted right-click context menu for workspace file tree rows and root whitespace.
 */
import type { WorkspaceDirectoryEntry } from "@pamu/contracts";
import {
  AtSign,
  Copy,
  ExternalLink,
  FilePlus,
  FolderOpen,
  FolderPlus,
  Globe,
  Pencil,
  Trash2,
} from "lucide-react";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import { ContextMenuSeparator } from "@/components/ui/context-menu";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { useSettingsStore } from "@/state";
import { getParentRelativeDir } from "./fileTreeModel";

export interface WorkspaceFileTreeContextMenuProps {
  entry: WorkspaceDirectoryEntry | null;
  anchor?: ComponentProps<typeof AppContextMenuContent>["anchor"];
  finalFocus?: ComponentProps<typeof AppContextMenuContent>["finalFocus"];
  onStartCreate?: (kind: "file" | "directory", parentDir?: string) => void;
  onStartRename?: (entry: WorkspaceDirectoryEntry) => void;
  onRequestTrash?: (entry: WorkspaceDirectoryEntry) => void;
  onCopyRelativePath: (entry: WorkspaceDirectoryEntry) => void;
  onCopyAbsolutePath: (entry: WorkspaceDirectoryEntry) => void;
  onRevealInFileManager: (entry: WorkspaceDirectoryEntry) => void;
  onOpenExternal: (entry: WorkspaceDirectoryEntry) => void;
  onPreviewHtml?: (entry: WorkspaceDirectoryEntry) => void;
  onInsertMention: (entry: WorkspaceDirectoryEntry) => void;
}

// Renders the hoisted context menu actions for a workspace tree entry or root whitespace.
export function WorkspaceFileTreeContextMenu({
  entry,
  anchor,
  finalFocus,
  onStartCreate,
  onStartRename,
  onRequestTrash,
  onCopyRelativePath,
  onCopyAbsolutePath,
  onRevealInFileManager,
  onOpenExternal,
  onPreviewHtml,
  onInsertMention,
}: WorkspaceFileTreeContextMenuProps) {
  const { t } = useTranslation();
  const createParentDir = entry
    ? entry.kind === "directory"
      ? entry.relativePath
      : getParentRelativeDir(entry.relativePath)
    : "";
  const canPreviewHtml =
    Boolean(onPreviewHtml) &&
    entry !== null &&
    entry.kind === "file" &&
    isHtmlWorkspacePath(entry.relativePath);
  const isMac =
    useSettingsStore((state) => state.hostInfo.platform) === "macos";

  return (
    <AppContextMenuContent
      className="min-w-52"
      anchor={anchor}
      finalFocus={finalFocus}
    >
      {onStartCreate && (
        <>
          <AppContextMenuItem
            data-testid="workspace-tree-ctx-new-file"
            onClick={() => onStartCreate("file", createParentDir)}
            className="text-sm"
          >
            <FilePlus className="size-3.5" />
            <span>{t("files.newFile")}</span>
          </AppContextMenuItem>
          <AppContextMenuItem
            data-testid="workspace-tree-ctx-new-folder"
            onClick={() => onStartCreate("directory", createParentDir)}
            className="text-sm"
          >
            <FolderPlus className="size-3.5" />
            <span>{t("files.newFolder")}</span>
          </AppContextMenuItem>
          {entry && <ContextMenuSeparator />}
        </>
      )}
      {entry && (onStartRename || onRequestTrash) && (
        <>
          {onStartRename && (
            <AppContextMenuItem
              data-testid="workspace-tree-ctx-rename"
              onClick={() => onStartRename(entry)}
              className="text-sm"
            >
              <Pencil className="size-3.5" />
              <span className="flex-1">{t("files.rename")}</span>
              <span className="ml-4 font-mono text-xs text-subtle-foreground">
                F2
              </span>
            </AppContextMenuItem>
          )}
          {onRequestTrash && (
            <AppContextMenuItem
              data-testid="workspace-tree-ctx-trash"
              onClick={() => onRequestTrash(entry)}
              className="text-sm text-destructive-surface-foreground focus:text-destructive-surface-foreground"
            >
              <Trash2 className="size-3.5" />
              <span className="flex-1">{t("files.moveToTrash")}</span>
              <span className="ml-4 font-mono text-xs opacity-75">
                {isMac ? "⌘⌫" : "Del"}
              </span>
            </AppContextMenuItem>
          )}
          <ContextMenuSeparator />
        </>
      )}
      {entry && canPreviewHtml && onPreviewHtml && (
        <>
          <AppContextMenuItem
            onClick={() => onPreviewHtml(entry)}
            className="text-sm"
          >
            <Globe className="size-3.5" />
            <span>{t("markdown.previewHtmlInBrowser")}</span>
          </AppContextMenuItem>
          <ContextMenuSeparator />
        </>
      )}
      {entry && (
        <>
          <AppContextMenuItem
            onClick={() => onCopyRelativePath(entry)}
            className="text-sm"
          >
            <Copy className="size-3.5" />
            <span>{t("files.copyRelativePath")}</span>
          </AppContextMenuItem>
          <AppContextMenuItem
            onClick={() => onCopyAbsolutePath(entry)}
            className="text-sm"
          >
            <Copy className="size-3.5" />
            <span>{t("files.copyAbsolutePath")}</span>
          </AppContextMenuItem>
          <ContextMenuSeparator />
          <AppContextMenuItem
            onClick={() => onRevealInFileManager(entry)}
            className="text-sm"
          >
            <FolderOpen className="size-3.5" />
            <span>{t("files.revealInFileManager")}</span>
          </AppContextMenuItem>
          <AppContextMenuItem
            onClick={() => onOpenExternal(entry)}
            className="text-sm"
          >
            <ExternalLink className="size-3.5" />
            <span>{t("files.openExternal")}</span>
          </AppContextMenuItem>
          <ContextMenuSeparator />
          <AppContextMenuItem
            onClick={() => onInsertMention(entry)}
            className="text-sm"
          >
            <AtSign className="size-3.5" />
            <span>{t("files.insertMention")}</span>
          </AppContextMenuItem>
        </>
      )}
    </AppContextMenuContent>
  );
}
