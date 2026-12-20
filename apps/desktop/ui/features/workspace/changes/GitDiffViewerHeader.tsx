/**
 * Diff viewer header toolbar for `GitDiffViewerPane`.
 * Displays file metadata, change badge, line stats, unified/split toggle, line-wrap toggle,
 * stage/unstage CTA, external open, and optional narrow-mode close button.
 */

import type { GitChangeEntry, GitDiffScope } from "@pamu/contracts";
import { cn } from "cn";
import {
  Columns2,
  ExternalLink,
  Minus,
  Plus,
  Rows3,
  WrapText,
  X,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppTooltipContent } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import {
  type GitDiffViewStyle,
  getGitChangeBadgeMeta,
  splitChangePath,
} from "@/features/workspace/git";

export interface GitDiffViewerHeaderProps {
  entry: GitChangeEntry;
  scope: GitDiffScope;
  displayPath: string;
  highLineMode: boolean;
  showDiffLayoutControls: boolean;
  showWrapControl: boolean;
  canOpenWorkspaceFile: boolean;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  writeLeaseBusy: boolean;
  mutating: boolean;
  onDiffStyleChange: (style: GitDiffViewStyle) => void;
  onToggleWrapLines: () => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onOpenExternal: (entry: GitChangeEntry) => void;
  onCloseDiff?: () => void;
}

// Renders the single-file diff viewer header bar and action controls.
export function GitDiffViewerHeader({
  entry,
  scope,
  displayPath,
  highLineMode,
  showDiffLayoutControls,
  showWrapControl,
  canOpenWorkspaceFile,
  diffStyle,
  wrapLines,
  writeLeaseBusy,
  mutating,
  onDiffStyleChange,
  onToggleWrapLines,
  onToggleStageEntry,
  onOpenExternal,
  onCloseDiff,
}: GitDiffViewerHeaderProps) {
  const { t } = useTranslation();
  const { fileName, parentDir } = splitChangePath(displayPath);
  const badge = getGitChangeBadgeMeta(entry.kind);
  const isStagedScope = scope === "staged";
  const stageDisabled = writeLeaseBusy || mutating;
  const stageLabel = isStagedScope ? t("git.unstageFile") : t("git.stageFile");
  const stageTooltip = writeLeaseBusy
    ? t("git.writeLeaseBlockedTooltip")
    : stageLabel;

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3">
      <div className="flex min-w-0 flex-1 items-center gap-2 overflow-hidden">
        <WorkspaceFileIcon
          name={fileName}
          kind="file"
          className="size-3.5 shrink-0"
        />
        <div
          title={displayPath}
          className="flex min-w-0 items-baseline gap-1.5 overflow-hidden"
        >
          <span className="shrink-0 truncate font-mono text-sm font-medium text-foreground">
            {fileName}
          </span>
          {parentDir && (
            <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
              {parentDir}
            </span>
          )}
        </div>

        <span
          className={cn(
            "shrink-0 font-mono text-xs font-semibold",
            badge.colorClass,
          )}
        >
          {badge.letter}
        </span>

        {!entry.isBinary && (entry.additions > 0 || entry.deletions > 0) && (
          <span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
            {entry.additions > 0 && (
              <span className="text-git-added">+{entry.additions}</span>
            )}
            {entry.deletions > 0 && (
              <span className="text-git-deleted">-{entry.deletions}</span>
            )}
          </span>
        )}

        {highLineMode && (
          <StatusBadge tone="neutral" className="shrink-0 font-normal">
            {t("files.plainTextHighLineBadge")}
          </StatusBadge>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {showDiffLayoutControls && (
          <ToggleGroup
            value={[diffStyle]}
            onValueChange={(next) => {
              const chosen = next[0];
              if (chosen === "unified" || chosen === "split") {
                onDiffStyleChange(chosen);
              }
            }}
            spacing={0}
            className="rounded-md border border-border-subtle bg-surface p-0.5"
          >
            <ToggleGroupItem
              value="unified"
              data-testid="git-diff-style-unified"
              aria-label={t("git.diffStyleUnified")}
              className={cn(
                "h-6 gap-1 rounded-sm px-2 text-xs font-medium text-muted-foreground hover:text-foreground",
                diffStyle === "unified" && "bg-selected text-foreground",
              )}
            >
              <Rows3 className="size-3" />
              <span>{t("git.diffStyleUnified")}</span>
            </ToggleGroupItem>
            <ToggleGroupItem
              value="split"
              data-testid="git-diff-style-split"
              aria-label={t("git.diffStyleSplit")}
              className={cn(
                "h-6 gap-1 rounded-sm px-2 text-xs font-medium text-muted-foreground hover:text-foreground",
                diffStyle === "split" && "bg-selected text-foreground",
              )}
            >
              <Columns2 className="size-3" />
              <span>{t("git.diffStyleSplit")}</span>
            </ToggleGroupItem>
          </ToggleGroup>
        )}

        {showWrapControl && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="git-diff-toggle-wrap"
                  aria-label={t("files.toggleWrap")}
                  aria-pressed={wrapLines}
                  onClick={onToggleWrapLines}
                  className={cn(
                    "text-muted-foreground",
                    wrapLines && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <WrapText />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("files.toggleWrap")}</span>
            </AppTooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="git-diff-stage-button"
                disabled={stageDisabled}
                onClick={() => onToggleStageEntry(entry)}
              />
            }
          >
            {isStagedScope ? <Minus /> : <Plus />}
            <span>{stageLabel}</span>
          </TooltipTrigger>
          <AppTooltipContent side="bottom">
            <span className="text-sm">{stageTooltip}</span>
          </AppTooltipContent>
        </Tooltip>

        {canOpenWorkspaceFile && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("files.openExternal")}
                  onClick={() => onOpenExternal(entry)}
                  className="text-muted-foreground"
                />
              }
            >
              <ExternalLink />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("files.openExternal")}</span>
            </AppTooltipContent>
          </Tooltip>
        )}

        {onCloseDiff && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("git.closeDiff")}
                  onClick={onCloseDiff}
                  className="text-muted-foreground"
                />
              }
            >
              <X />
            </TooltipTrigger>
            <AppTooltipContent side="bottom">
              <span className="text-sm">{t("git.closeDiff")}</span>
            </AppTooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  );
}
