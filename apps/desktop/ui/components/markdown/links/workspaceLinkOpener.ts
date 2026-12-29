/**
 * Bounded LRU-cached resolver and dispatcher routing clicked workspace links, inline-code paths,
 * `@` reference chips, and tool-row file entries to the right side pane, external editor, or clipboard.
 */
import { LRUCache } from "lru-cache";
import {
  openInExternalEditor,
  prepareBrowserWorkspaceFile,
  revealWorkspacePath,
} from "@/agent/shell";
import {
  searchWorkspaceFiles,
  validateWorkspaceReferences,
} from "@/agent/workspaceClient";
import { isHtmlWorkspacePath } from "@/lib/browser-preview";
import { writeClipboardText } from "@/lib/clipboard";
import {
  extractPathBasename,
  joinWorkspaceAbsolutePath,
} from "@/lib/executionRoot";
import type { WorkspaceMarkdownTarget } from "@/lib/markdown-links";
import { appToast, useLayoutStore, useWorkbenchSyncStore } from "@/state";
import type { MarkdownWorkspaceContextValue } from "./MarkdownWorkspaceContext";

export const MAX_LINK_RESOLUTION_CACHE = 512;
const LINK_RESOLUTION_TTL_MS = 15_000;

export interface CachedWorkspaceLinkResolution {
  valid: boolean;
  kind: "file" | "directory";
  resolvedPath: string;
}

const resolutionCache = new LRUCache<string, CachedWorkspaceLinkResolution>({
  max: MAX_LINK_RESOLUTION_CACHE,
  ttl: LINK_RESOLUTION_TTL_MS,
});

// Returns the current cached link-resolution entry count (used to verify bounded eviction).
export function getWorkspaceLinkResolutionCacheSize(): number {
  return resolutionCache.size;
}

// Formats a relative path with an optional `:line` or `:line-endLine` suffix for clipboard copies.
export function formatWorkspaceLinkCopyPath(
  target: Pick<WorkspaceMarkdownTarget, "relativePath" | "line" | "endLine">,
  basePath?: string,
): string {
  const pathText = basePath ?? target.relativePath;
  if (target.line === undefined) return pathText;
  if (target.endLine !== undefined && target.endLine > target.line) {
    return `${pathText}:${target.line}-${target.endLine}`;
  }
  return `${pathText}:${target.line}`;
}

// Validates one candidate workspace reference against Rust physical path boundaries.
async function validateSingleCandidate(
  ctx: MarkdownWorkspaceContextValue,
  relativePath: string,
  basename: string,
  explicitDirectory: boolean,
): Promise<CachedWorkspaceLinkResolution | null> {
  const results = await validateWorkspaceReferences({
    workspaceId: ctx.workspaceId,
    worktreePath: ctx.worktreePath,
    references: [
      {
        relativePath,
        label: basename,
        kind: explicitDirectory ? "directory" : "file",
      },
    ],
  });
  const first = results[0];
  if (first?.valid && first.kind) {
    return {
      valid: true,
      kind: first.kind,
      resolvedPath: first.relativePath,
    };
  }
  return null;
}

// Falls back to workspace search when a literal link omits parent directories (`[App.tsx](App.tsx)`).
async function lookupUniqueSearchMatch(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
): Promise<CachedWorkspaceLinkResolution | null> {
  if (!target.relativePath || target.explicitDirectory) return null;
  const query = target.basename || target.relativePath;
  try {
    const response = await searchWorkspaceFiles({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      query,
      limit: 25,
    });
    const wanted = target.relativePath.replace(/\\/g, "/").toLowerCase();
    const leaf = target.basename.toLowerCase();
    const suffixMatches = response.entries.filter((entry) => {
      const candidate = entry.relativePath.replace(/\\/g, "/").toLowerCase();
      return candidate === wanted || candidate.endsWith(`/${wanted}`);
    });
    if (suffixMatches.length === 1 && suffixMatches[0]) {
      return {
        valid: true,
        kind: suffixMatches[0].kind,
        resolvedPath: suffixMatches[0].relativePath,
      };
    }
    const basenameMatches = response.entries.filter(
      (entry) => entry.label.toLowerCase() === leaf,
    );
    if (basenameMatches.length === 1 && basenameMatches[0]) {
      return {
        valid: true,
        kind: basenameMatches[0].kind,
        resolvedPath: basenameMatches[0].relativePath,
      };
    }
  } catch {
    // Search fallback fails closed without blocking literal opening attempts.
  }
  return null;
}

// Resolves a candidate target against Rust physical boundaries (with root fallback when `baseDir` missed).
export async function resolveWorkspaceLinkEntry(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
): Promise<CachedWorkspaceLinkResolution> {
  if (!target.relativePath) {
    return { valid: true, kind: "directory", resolvedPath: "" };
  }
  const cacheKey = `${ctx.rootKey}::${target.relativePath}`;
  const cached = resolutionCache.get(cacheKey);
  if (cached) return cached;

  let resolution: CachedWorkspaceLinkResolution = {
    valid: false,
    kind: target.explicitDirectory ? "directory" : "file",
    resolvedPath: target.relativePath,
  };
  try {
    const direct = await validateSingleCandidate(
      ctx,
      target.relativePath,
      target.basename,
      target.explicitDirectory,
    );
    if (direct) {
      resolution = direct;
    } else {
      const cleanBase = ctx.baseDir
        ?.trim()
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      const rootFallbackPath =
        cleanBase && target.relativePath.startsWith(`${cleanBase}/`)
          ? target.relativePath.slice(cleanBase.length + 1)
          : null;
      const rootFallback = rootFallbackPath
        ? await validateSingleCandidate(
            ctx,
            rootFallbackPath,
            target.basename,
            target.explicitDirectory,
          )
        : null;
      if (rootFallback) {
        resolution = rootFallback;
      } else {
        const searchMatch = await lookupUniqueSearchMatch(ctx, target);
        if (searchMatch) {
          resolution = searchMatch;
        }
      }
    }
    resolutionCache.set(cacheKey, resolution);
  } catch {
    return resolution;
  }
  return resolution;
}

export interface OpenWorkspaceLinkOptions {
  preferExternalEditor?: boolean;
  preferChangesDiff?: boolean;
  preferSourcePreview?: boolean;
}

// Routes a clicked workspace file/folder target to the right side pane (`Files`/`Changes`) or external editor.
export async function openWorkspaceLinkTarget(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
  options: OpenWorkspaceLinkOptions = {},
): Promise<void> {
  const resolved = await resolveWorkspaceLinkEntry(ctx, target);
  const relativePath = resolved.resolvedPath || target.relativePath;

  if (options.preferExternalEditor) {
    try {
      await openInExternalEditor({
        workspaceId: ctx.workspaceId,
        worktreePath: ctx.worktreePath,
        relativePath: relativePath || null,
        line: target.line ?? null,
        column: target.column ?? null,
      });
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
    }
    return;
  }

  if (
    resolved.kind === "directory" ||
    (!relativePath && target.explicitDirectory)
  ) {
    useLayoutStore.getState().openSidePaneTab("files");
    useWorkbenchSyncStore.getState().requestRevealWorkspaceEntry({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      rootKey: ctx.rootKey,
      relativePath,
      kind: "directory",
    });
    return;
  }

  if (options.preferChangesDiff && ctx.isGitRepo) {
    useLayoutStore.getState().openSidePaneTab("changes");
    useWorkbenchSyncStore.getState().requestOpenWorkspaceDiff({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      rootKey: ctx.rootKey,
      relativePath,
    });
    return;
  }

  if (
    !options.preferSourcePreview &&
    target.line === undefined &&
    isHtmlWorkspacePath(relativePath)
  ) {
    openWorkspaceHtmlInBrowser({
      workspaceId: ctx.workspaceId,
      relativePath,
      worktreePath: ctx.worktreePath,
    });
    return;
  }

  useLayoutStore.getState().openFileTab({
    rootKey: ctx.rootKey,
    workspaceId: ctx.workspaceId,
    worktreePath: ctx.worktreePath,
    relativePath,
    title: extractPathBasename(relativePath),
  });
  useWorkbenchSyncStore.getState().requestOpenWorkspaceFile({
    workspaceId: ctx.workspaceId,
    worktreePath: ctx.worktreePath,
    rootKey: ctx.rootKey,
    relativePath,
    line: target.line,
    endLine: target.endLine,
  });
}

// Opens a workspace target directly in the user's configured external editor at an optional line/column.
export async function openWorkspaceTargetExternal(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
): Promise<void> {
  await openWorkspaceLinkTarget(ctx, target, { preferExternalEditor: true });
}

// Reveals a workspace file or directory in the host OS file manager.
export async function revealWorkspaceTargetInFileManager(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
): Promise<void> {
  const resolved = await resolveWorkspaceLinkEntry(ctx, target);
  const relativePath = resolved.resolvedPath || target.relativePath;
  try {
    await revealWorkspacePath({
      workspaceId: ctx.workspaceId,
      worktreePath: ctx.worktreePath,
      relativePath: relativePath || ".",
    });
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
  }
}

// Copies the resolved workspace-relative path (preserving any line range) to clipboard with toast confirmation.
export async function copyWorkspaceTargetRelativePath(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
  copiedLabel: string,
): Promise<void> {
  const resolved = await resolveWorkspaceLinkEntry(ctx, target);
  const relativePath = resolved.resolvedPath || target.relativePath;
  const ok = await writeClipboardText(
    formatWorkspaceLinkCopyPath(target, relativePath),
  );
  if (ok) appToast.info(copiedLabel);
}

// Copies the resolved native absolute path under `executionPath` (preserving any line range) to clipboard.
export async function copyWorkspaceTargetAbsolutePath(
  ctx: MarkdownWorkspaceContextValue,
  target: WorkspaceMarkdownTarget,
  copiedLabel: string,
): Promise<void> {
  const resolved = await resolveWorkspaceLinkEntry(ctx, target);
  const relativePath = resolved.resolvedPath || target.relativePath;
  const absolute = joinWorkspaceAbsolutePath(ctx.executionPath, relativePath);
  const ok = await writeClipboardText(
    formatWorkspaceLinkCopyPath(target, absolute),
  );
  if (ok) appToast.info(copiedLabel);
}

// Registers a workspace `.html`/`.htm` file on the loopback server and opens it in a browser tab.
export function openWorkspaceHtmlInBrowser(params: {
  workspaceId: string;
  relativePath: string;
  worktreePath?: string | null;
  title?: string;
}): void {
  void prepareBrowserWorkspaceFile({
    workspaceId: params.workspaceId,
    relativePath: params.relativePath,
    worktreePath: params.worktreePath ?? null,
  })
    .then((url) => {
      useLayoutStore.getState().openBrowserTab({
        url,
        title: params.title ?? extractPathBasename(params.relativePath),
        sourceFile: {
          workspaceId: params.workspaceId,
          worktreePath: params.worktreePath ?? null,
          relativePath: params.relativePath,
        },
      });
    })
    .catch((error) => {
      appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
    });
}
