/**
 * Shared Base UI context-menu items for clickable workspace file and directory targets
 * across Markdown links, inline-code file chips, and sent user message `@` reference chips.
 */
import {
  Copy,
  ExternalLink,
  FolderOpen,
  GitCompareArrows,
  Globe,
  PanelRightOpen,
} from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  AppContextMenuContent,
  AppContextMenuItem,
} from "@/components/Overlays";
import { ContextMenuSeparator } from "@/components/ui/context-menu";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import { useSettingsStore } from "@/state";
import type { MarkdownWorkspaceContextValue } from "./MarkdownWorkspaceContext";
import {
  copyWorkspaceTargetAbsolutePath,
  copyWorkspaceTargetRelativePath,
  openWorkspaceHtmlInBrowser,
  openWorkspaceLinkTarget,
  openWorkspaceTargetExternal,
  resolveWorkspaceLinkEntry,
  revealWorkspaceTargetInFileManager,
} from "./workspaceLinkOpener";

interface WorkspaceTargetContextMenuProps {
  ctx: MarkdownWorkspaceContextValue;
  target: WorkspaceMarkdownTarget;
  showGitChanges?: boolean;
}

// Renders standardized right-click actions for one workspace file or directory link.
export function WorkspaceTargetContextMenu({
  ctx,
  target,
  showGitChanges = true,
}: WorkspaceTargetContextMenuProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const [resolvedKind, setResolvedKind] = useState<"file" | "directory" | null>(
    target.explicitDirectory ? "directory" : null,
  );

  // Resolve entries without a trailing slash so directory links omit the Git diff menu action.
  useEffect(() => {
    if (
      target.explicitDirectory ||
      !target.relativePath ||
      !showGitChanges ||
      !ctx.isGitRepo
    ) {
      return;
    }
    let active = true;
    void resolveWorkspaceLinkEntry(ctx, target).then((resolved) => {
      if (active) setResolvedKind(resolved.kind);
    });
    return () => {
      active = false;
    };
  }, [ctx, showGitChanges, target]);

  const canViewChanges =
    showGitChanges &&
    Boolean(ctx.isGitRepo) &&
    !target.explicitDirectory &&
    resolvedKind !== "directory" &&
    Boolean(target.relativePath);

  const canPreviewHtml =
    !target.explicitDirectory &&
    resolvedKind !== "directory" &&
    isHtmlWorkspacePath(target.relativePath);

  const openHtmlPreview = () => {
    void resolveWorkspaceLinkEntry(ctx, target).then((resolved) => {
      openWorkspaceHtmlInBrowser({
        workspaceId: ctx.workspaceId,
        relativePath: resolved.resolvedPath || target.relativePath,
        worktreePath: ctx.worktreePath,
      });
    });
  };

  return (
    <AppContextMenuContent>
      {canPreviewHtml ? (
        <>
          <AppContextMenuItem onClick={openHtmlPreview}>
            <Globe />
            <span>{t("markdown.previewHtmlInBrowser")}</span>
          </AppContextMenuItem>
          <AppContextMenuItem
            onClick={() =>
              void openWorkspaceLinkTarget(ctx, target, {
                preferSourcePreview: true,
              })
            }
          >
            <PanelRightOpen />
            <span>{t("markdown.viewSource")}</span>
          </AppContextMenuItem>
        </>
      ) : (
        <AppContextMenuItem
          onClick={() => void openWorkspaceLinkTarget(ctx, target)}
        >
          <PanelRightOpen />
          <span>{t("markdown.openInSidePane")}</span>
        </AppContextMenuItem>
      )}
      {canViewChanges && (
        <AppContextMenuItem
          onClick={() =>
            void openWorkspaceLinkTarget(ctx, target, {
              preferChangesDiff: true,
            })
          }
        >
          <GitCompareArrows />
          <span>{t("markdown.viewGitChanges")}</span>
        </AppContextMenuItem>
      )}
      <AppContextMenuItem
        onClick={() => void openWorkspaceTargetExternal(ctx, target)}
      >
        <ExternalLink />
        <span>{t("markdown.openInExternalEditor")}</span>
      </AppContextMenuItem>
      <AppContextMenuItem
        onClick={() => void revealWorkspaceTargetInFileManager(ctx, target)}
      >
        <FolderOpen />
        <span>{t(resolveRevealInFileManagerKey(platform))}</span>
      </AppContextMenuItem>
      <ContextMenuSeparator />
      <AppContextMenuItem
        onClick={() =>
          void copyWorkspaceTargetRelativePath(
            ctx,
            target,
            t("markdown.copiedRelativePath"),
          )
        }
      >
        <Copy />
        <span>{t("markdown.copyRelativePath")}</span>
      </AppContextMenuItem>
      <AppContextMenuItem
        onClick={() =>
          void copyWorkspaceTargetAbsolutePath(
            ctx,
            target,
            t("markdown.copiedAbsolutePath"),
          )
        }
      >
        <Copy />
        <span>{t("markdown.copyAbsolutePath")}</span>
      </AppContextMenuItem>
    </AppContextMenuContent>
  );
}
