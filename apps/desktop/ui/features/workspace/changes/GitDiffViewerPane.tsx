/**
 * Single-file Git diff viewer pane powered by the unified `@pierre/diffs` `<CodeView>`.
 * Delegates header controls to `GitDiffViewerHeader` and routes loading, error, binary cards,
 * >8 MiB truncated prefixes, empty diffs, raw patch fallback, and full-context `<CodeView>` diffs.
 */

import type {
  GitChangeEntry,
  GitDiffResult,
  GitDiffScope,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertCircle,
  AlertTriangle,
  ExternalLink,
  FileDiff,
  FolderOpen,
  RefreshCw,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { CodeView } from "@/components/code-view";
import { EmptyState } from "@/components/EmptyState";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  formatFileByteSize,
  TRUNCATED_PREVIEW_PREFIX_BYTES,
} from "@/features/workspace/file-preview";
import {
  type GitDiffViewStyle,
  splitChangePath,
} from "@/features/workspace/git";
import { classifyGitDiffView } from "@/features/workspace/git/gitDiffClassifier";
import { GitDiffViewerHeader } from "./GitDiffViewerHeader";

export interface GitDiffViewerPaneProps {
  entry: GitChangeEntry | null;
  scope: GitDiffScope;
  diff: GitDiffResult | null;
  loading: boolean;
  error: string | null;
  diffStyle: GitDiffViewStyle;
  wrapLines: boolean;
  mutating: boolean;
  onDiffStyleChange: (style: GitDiffViewStyle) => void;
  onToggleWrapLines: () => void;
  onToggleStageEntry: (entry: GitChangeEntry) => void;
  onOpenExternal: (entry: GitChangeEntry) => void;
  onRevealInFileManager: (entry: GitChangeEntry) => void;
  onRetryDiff: () => void;
  onCloseDiff?: () => void;
}

// Displays the selected file's Git diff inside the Changes workbench using the shared `<CodeView>`.
export function GitDiffViewerPane({
  entry,
  scope,
  diff,
  loading,
  error,
  diffStyle,
  wrapLines,
  mutating,
  onDiffStyleChange,
  onToggleWrapLines,
  onToggleStageEntry,
  onOpenExternal,
  onRevealInFileManager,
  onRetryDiff,
  onCloseDiff,
}: GitDiffViewerPaneProps) {
  const { t } = useTranslation();
  const paneRef = useRef<HTMLElement | null>(null);
  const [isNarrowPane, setIsNarrowPane] = useState(false);

  // Degrades persisted split diffs to unified below 600px where the Split toggle is hidden.
  useEffect(() => {
    const node = paneRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const update = () => {
      const width = node.getBoundingClientRect().width;
      setIsNarrowPane(width > 0 && width < 600);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const classified = useMemo(
    () => (diff ? classifyGitDiffView(diff) : null),
    [diff],
  );

  if (!entry) {
    return (
      <EmptyState
        compact
        data-testid="git-diff-empty-selection"
        icon={<FileDiff className="size-4" />}
        title={t("git.diffSelectFileTitle")}
        description={t("git.diffSelectFileDescription")}
        className="min-h-0 flex-1"
      />
    );
  }

  const displayPath = entry.workspaceRelativePath ?? entry.path;
  const { fileName } = splitChangePath(displayPath);
  const canOpenWorkspaceFile =
    entry.workspaceRelativePath !== null && entry.kind !== "deleted";
  const showDiffLayoutControls = classified?.kind === "code_diff";
  const showWrapControl =
    classified?.kind === "code_diff" ||
    classified?.kind === "raw_fallback" ||
    classified?.kind === "truncated";

  return (
    <section
      ref={paneRef}
      data-testid="git-diff-viewer-pane"
      aria-label={t("git.diffViewerAriaLabel", { path: displayPath })}
      className="@container/diff-viewer flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      <GitDiffViewerHeader
        entry={entry}
        scope={scope}
        displayPath={displayPath}
        highLineMode={Boolean(
          classified?.kind === "code_diff" && classified.highLineMode,
        )}
        showDiffLayoutControls={showDiffLayoutControls}
        showWrapControl={showWrapControl}
        canOpenWorkspaceFile={canOpenWorkspaceFile}
        diffStyle={diffStyle}
        wrapLines={wrapLines}
        mutating={mutating}
        onDiffStyleChange={onDiffStyleChange}
        onToggleWrapLines={onToggleWrapLines}
        onToggleStageEntry={onToggleStageEntry}
        onOpenExternal={onOpenExternal}
        onCloseDiff={onCloseDiff}
      />

      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {loading ? (
          <div
            data-testid="git-diff-loading"
            className="flex min-h-0 flex-1 items-center justify-center gap-2 text-sm text-muted-foreground"
          >
            <AppSpinner className="size-4" />
            <span>{t("git.loadingDiff")}</span>
          </div>
        ) : error ? (
          <EmptyState
            compact
            data-testid="git-diff-error"
            icon={
              <AlertCircle className="size-4 text-destructive-surface-foreground" />
            }
            title={t("git.diffErrorTitle")}
            description={error}
            action={
              <div className="flex flex-wrap items-center justify-center gap-2">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={onRetryDiff}
                >
                  <RefreshCw />
                  <span>{t("files.retry")}</span>
                </Button>
                {canOpenWorkspaceFile && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onOpenExternal(entry)}
                  >
                    <ExternalLink />
                    <span>{t("files.openExternal")}</span>
                  </Button>
                )}
              </div>
            }
            className="min-h-0 flex-1"
          />
        ) : !classified ? null : classified.kind === "binary" ? (
          <div
            data-testid="git-diff-binary"
            className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-8"
          >
            <EmptyState
              compact
              icon={
                <WorkspaceFileIcon
                  name={fileName}
                  kind="file"
                  className="size-5"
                />
              }
              title={<span className="truncate">{fileName}</span>}
              description={t("git.binaryDiffDescription")}
              action={
                canOpenWorkspaceFile ? (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onOpenExternal(entry)}
                    >
                      <ExternalLink />
                      <span>{t("files.openExternal")}</span>
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => onRevealInFileManager(entry)}
                    >
                      <FolderOpen />
                      <span>{t("files.revealInFileManager")}</span>
                    </Button>
                  </div>
                ) : undefined
              }
              className="w-full max-w-sm flex-none"
            />
          </div>
        ) : classified.kind === "truncated" ? (
          <div
            data-testid="git-diff-truncated"
            className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
          >
            <StatusAlert
              flush
              tone="warning"
              icon={<AlertTriangle />}
              title={t("git.truncatedDiffTitle", {
                limit: formatFileByteSize(classified.limitBytes),
              })}
              description={t("git.truncatedDiffDescription", {
                size: formatFileByteSize(classified.byteLength),
                limit: formatFileByteSize(classified.limitBytes),
                prefix: formatFileByteSize(TRUNCATED_PREVIEW_PREFIX_BYTES),
              })}
              className="shrink-0 border-b border-border-subtle"
              action={
                canOpenWorkspaceFile ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    onClick={() => onOpenExternal(entry)}
                  >
                    <ExternalLink />
                    <span>{t("files.openExternal")}</span>
                  </Button>
                ) : undefined
              }
            />
            <div className="pamu-code-body min-h-0 flex-1 overflow-auto bg-background px-3.5 py-2.5 font-mono text-foreground">
              <pre
                data-testid="git-diff-truncated-preview"
                className={cn(
                  "m-0 font-mono",
                  wrapLines
                    ? "whitespace-pre-wrap break-words"
                    : "whitespace-pre",
                )}
              >
                {classified.previewText}
              </pre>
            </div>
          </div>
        ) : classified.kind === "empty" ? (
          <EmptyState
            compact
            data-testid="git-diff-empty-content"
            title={t("git.emptyDiffTitle")}
            description={t("git.emptyDiffDescription")}
            className="min-h-0 flex-1"
          />
        ) : classified.kind === "raw_fallback" ? (
          <CodeView
            type="diff"
            patch={classified.text}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        ) : (
          <CodeView
            type="diff"
            fileDiffs={classified.fileDiffs}
            patch={classified.rawPatch}
            diffStyle={isNarrowPane ? "unified" : diffStyle}
            wrapLines={wrapLines}
            showFileHeader={false}
          />
        )}
      </div>
    </section>
  );
}
