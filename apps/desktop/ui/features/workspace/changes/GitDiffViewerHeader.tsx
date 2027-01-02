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
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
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
  mutating: boolean;
  readOnly?: boolean;
  commitShortOid?: string | null;
  baseRef?: string | null;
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
  mutating,
  readOnly = false,
  commitShortOid = null,
  baseRef = null,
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
  const stageDisabled = mutating;
  const stageLabel = isStagedScope ? t("git.unstageFile") : t("git.stageFile");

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
          <span className="min-w-0 truncate font-mono text-sm font-medium text-foreground">
            {fileName}
          </span>
          {parentDir && (
            <span className="hidden min-w-0 truncate font-mono text-xs text-muted-foreground @[440px]/diff-viewer:inline">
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

        {commitShortOid && (
          <span
            data-testid="git-diff-commit-oid"
            className="shrink-0 rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-xs text-subtle-foreground"
          >
            {commitShortOid}
          </span>
        )}

        {!commitShortOid && baseRef && (
          <span
            data-testid="git-diff-base-ref"
            className="hidden max-w-36 shrink-0 truncate rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-xs text-subtle-foreground @[340px]/diff-viewer:inline"
          >
            {baseRef}
          </span>
        )}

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
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="shrink-0">
                  <StatusBadge tone="neutral" className="font-normal">
                    {t("files.plainTextHighLineBadge")}
                  </StatusBadge>
                </span>
              }
            />
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {t("files.plainTextHighLineTooltip")}
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {showDiffLayoutControls && (
          <div className="hidden @[600px]/diff-viewer:inline-flex">
            <SegmentedControl
              value={diffStyle}
              onValueChange={onDiffStyleChange}
              size="xs"
              ariaLabel={t("git.diffStyleAriaLabel")}
              options={[
                {
                  value: "unified",
                  label: t("git.diffStyleUnified"),
                  icon: <Rows3 />,
                  testId: "git-diff-style-unified",
                },
                {
                  value: "split",
                  label: t("git.diffStyleSplit"),
                  icon: <Columns2 />,
                  testId: "git-diff-style-split",
                },
              ]}
            />
          </div>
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

        {!readOnly && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid="git-diff-stage-button"
            disabled={stageDisabled}
            onClick={() => onToggleStageEntry(entry)}
          >
            {isStagedScope ? <Minus /> : <Plus />}
            <span>{stageLabel}</span>
          </Button>
        )}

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
