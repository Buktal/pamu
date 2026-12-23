/**
 * Shared host-boundary execution-root path actions (copy relative/absolute path, reveal in OS file manager,
 * and open with OS default app) reused across Files explorer, Changes pane, and File Preview pane.
 */

import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { openInExternalEditor, revealWorkspacePath } from "@/agent/shell";
import { sanitizePreviewErrorMessage } from "@/features/workspace/file-preview/filePreviewModel";
import { joinWorkspaceAbsolutePath } from "@/features/workspace/file-tree/fileTreeModel";
import { writeClipboardText } from "@/lib/clipboard";
import type { ExecutionRootContext } from "@/lib/executionRoot";

export interface UseWorkspacePathActionsOptions {
  executionRoot: Pick<
    ExecutionRootContext,
    "workspaceId" | "worktreePath" | "executionPath"
  > | null;
  onNotice?: (message: string) => void;
  onError?: (message: string) => void;
}

export interface WorkspacePathActions {
  copyRelativePath: (relativePath: string) => void;
  copyAbsolutePath: (relativePath: string, baseRootOverride?: string) => void;
  revealPathInFileManager: (relativePath: string | null) => void;
  openPathExternal: (relativePath: string | null, line?: number) => void;
}

// Provides memoized clipboard and host-boundary OS open/reveal handlers for a bound execution root.
export function useWorkspacePathActions({
  executionRoot,
  onNotice,
  onError,
}: UseWorkspacePathActionsOptions): WorkspacePathActions {
  const { t } = useTranslation();

  // Copies a POSIX relative path to the system clipboard with localized status feedback.
  const copyRelativePath = useCallback(
    (relativePath: string) => {
      void writeClipboardText(relativePath).then((ok) => {
        if (ok) {
          onNotice?.(t("files.copiedRelativePath"));
        } else {
          onError?.(t("files.copyFailed"));
        }
      });
    },
    [onError, onNotice, t],
  );

  // Copies the native absolute path constructed from `baseRootOverride ?? executionRoot.executionPath` to clipboard.
  const copyAbsolutePath = useCallback(
    (relativePath: string, baseRootOverride?: string) => {
      const baseRoot = baseRootOverride ?? executionRoot?.executionPath;
      if (!baseRoot) return;
      const absolutePath = joinWorkspaceAbsolutePath(baseRoot, relativePath);
      void writeClipboardText(absolutePath).then((ok) => {
        if (ok) {
          onNotice?.(t("files.copiedAbsolutePath"));
        } else {
          onError?.(t("files.copyFailed"));
        }
      });
    },
    [executionRoot?.executionPath, onError, onNotice, t],
  );

  // Reveals a relative path inside the bound execution root in the OS file manager through the host boundary.
  const revealPathInFileManager = useCallback(
    (relativePath: string | null) => {
      if (!executionRoot || !relativePath) return;
      void revealWorkspacePath({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        relativePath,
      }).catch((err) => {
        onError?.(
          sanitizePreviewErrorMessage(err, executionRoot.executionPath),
        );
      });
    },
    [executionRoot, onError],
  );

  // Opens a relative path (with optional 1-based line) in the configured external IDE or OS default app.
  const openPathExternal = useCallback(
    (relativePath: string | null, line?: number) => {
      if (!executionRoot) return;
      void openInExternalEditor({
        workspaceId: executionRoot.workspaceId,
        worktreePath: executionRoot.worktreePath,
        relativePath: relativePath ?? null,
        line: line ?? null,
      }).catch((err) => {
        onError?.(
          sanitizePreviewErrorMessage(err, executionRoot.executionPath),
        );
      });
    },
    [executionRoot, onError],
  );

  return {
    copyRelativePath,
    copyAbsolutePath,
    revealPathInFileManager,
    openPathExternal,
  };
}
