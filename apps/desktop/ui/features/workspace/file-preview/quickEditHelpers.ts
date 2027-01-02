/**
 * Pure helper utilities for inline quick-edit keyboard indentation, edit-state transitions,
 * and read-only eligibility reason resolution.
 */
import type { WorkspaceFilePreview } from "@pamu/contracts";
import { minBy } from "es-toolkit";
import { utf8ByteLength } from "@/lib/utils";
import type { ClassifiedFilePreview } from "./filePreviewModel";

export const MAX_FILE_PREVIEW_TABS = 64;
export const MAX_FILE_PREVIEW_PAYLOAD_BYTES = 32 * 1024 * 1024;

export type OpenFileTabResult =
  { ok: true } | { ok: false; reason: "dirty_tab_limit" };

// Applies one settled preview read result to a tab while keeping truncated text in source view.
export function applyPreviewReadResult<
  TTab extends {
    viewMode: "rendered" | "source";
    status:
      | { kind: "loading"; token: number }
      | { kind: "ready"; preview: WorkspaceFilePreview; payloadBytes: number }
      | { kind: "error"; error: string }
      | { kind: "evicted" };
  },
>(
  current: TTab,
  result:
    | { kind: "ready"; preview: WorkspaceFilePreview }
    | { kind: "error"; error: unknown }
    | { kind: "evicted" },
  formatError: (error: unknown) => string,
): TTab {
  return {
    ...current,
    viewMode:
      result.kind === "ready" &&
      result.preview.kind === "text" &&
      result.preview.truncated
        ? "source"
        : current.viewMode,
    status:
      result.kind === "ready"
        ? {
            kind: "ready",
            preview: result.preview,
            payloadBytes: previewPayloadBytes(result.preview),
          }
        : result.kind === "evicted"
          ? { kind: "evicted" }
          : { kind: "error", error: formatError(result.error) },
  };
}

// Validates optional 1-based line and end-line jump targets for opening a file preview tab.
export function resolveRequestedLineRange(target: {
  targetLine?: number;
  targetEndLine?: number;
}): { line: number; endLine: number } | null {
  const line =
    target.targetLine !== undefined &&
    Number.isInteger(target.targetLine) &&
    target.targetLine > 0
      ? target.targetLine
      : null;
  if (line === null) return null;
  const endLine =
    target.targetEndLine !== undefined &&
    Number.isInteger(target.targetEndLine) &&
    target.targetEndLine >= line
      ? target.targetEndLine
      : line;
  return { line, endLine };
}

// Deletes all map keys beginning with `prefix`.
export function deleteMapKeysByPrefix(
  map: Map<string, number>,
  prefix: string,
): void {
  for (const key of map.keys()) {
    if (key.startsWith(prefix)) map.delete(key);
  }
}

// Counts retained display content rather than the original disk size of truncated previews.
export function previewPayloadBytes(preview: WorkspaceFilePreview): number {
  if (preview.kind === "text") return utf8ByteLength(preview.content);
  if (preview.kind === "image" || preview.kind === "document") {
    return preview.dataBase64.length;
  }
  return 0;
}

// Compares two preview snapshots for display-equivalent content so background refreshes skip no-op updates.
export function areWorkspaceFilePreviewsEqual(
  left: WorkspaceFilePreview,
  right: WorkspaceFilePreview,
): boolean {
  if (left.kind !== right.kind || left.relativePath !== right.relativePath) {
    return false;
  }
  switch (left.kind) {
    case "text":
      return (
        right.kind === "text" &&
        left.content === right.content &&
        left.byteLength === right.byteLength &&
        left.lineCount === right.lineCount &&
        left.truncated === right.truncated &&
        left.limitBytes === right.limitBytes &&
        left.extension === right.extension &&
        left.contentSha256 === right.contentSha256 &&
        left.editable === right.editable &&
        (left.encoding ?? null) === (right.encoding ?? null)
      );
    case "image":
      return (
        right.kind === "image" &&
        left.mimeType === right.mimeType &&
        left.byteLength === right.byteLength &&
        left.dataBase64 === right.dataBase64
      );
    case "too_large_image":
      return (
        right.kind === "too_large_image" &&
        left.mimeType === right.mimeType &&
        left.byteLength === right.byteLength &&
        left.limitBytes === right.limitBytes
      );
    case "document":
      return (
        right.kind === "document" &&
        left.documentKind === right.documentKind &&
        left.mimeType === right.mimeType &&
        left.byteLength === right.byteLength &&
        left.dataBase64 === right.dataBase64
      );
    case "too_large_document":
      return (
        right.kind === "too_large_document" &&
        left.documentKind === right.documentKind &&
        left.mimeType === right.mimeType &&
        left.byteLength === right.byteLength &&
        left.limitBytes === right.limitBytes
      );
    case "binary":
      return (
        right.kind === "binary" &&
        left.byteLength === right.byteLength &&
        left.extension === right.extension &&
        left.mimeType === right.mimeType
      );
  }
}

export interface WorkspaceFileEditState {
  draftContent: string;
  baseContent: string;
  baseSha256: string | null;
  baseModifiedUnixMs: number | null;
  editEpoch: number;
  saving: boolean;
  saveError: string | null;
  conflict: boolean;
}

let nextEditEpoch = 0;

// Allocates a monotonic edit-session epoch so stale external-modification reads cannot revert saved edits.
export function allocEditEpoch(): number {
  nextEditEpoch += 1;
  return nextEditEpoch;
}

export interface SaveFileTabResult {
  ok: boolean;
  conflict?: boolean;
  error?: string;
}

// Returns whether a preview tab currently holds unsaved inline edits.
export function isTabDirty(tab: {
  edit: WorkspaceFileEditState | null;
}): boolean {
  return tab.edit !== null && tab.edit.draftContent !== tab.edit.baseContent;
}

// Returns whether a tab is safe to evict (neither dirty nor actively writing to disk).
export function isTabEvictable(tab: {
  edit: WorkspaceFileEditState | null;
}): boolean {
  return !isTabDirty(tab) && !tab.edit?.saving;
}

// Returns whether a loaded preview payload is eligible for inline UTF-8 editing.
export function isPreviewEditable(
  preview: WorkspaceFilePreview | null,
): preview is Extract<WorkspaceFilePreview, { kind: "text" }> {
  return (
    preview !== null &&
    preview.kind === "text" &&
    !preview.truncated &&
    preview.editable
  );
}

// Builds a clean initial edit state snapshot from an editable text preview payload.
export function createEditStateFromPreview(
  preview: Extract<WorkspaceFilePreview, { kind: "text" }>,
): WorkspaceFileEditState {
  return {
    draftContent: preview.content,
    baseContent: preview.content,
    baseSha256: preview.contentSha256,
    baseModifiedUnixMs: preview.modifiedUnixMs,
    editEpoch: allocEditEpoch(),
    saving: false,
    saveError: null,
    conflict: false,
  };
}

// Reconciles an externally re-read preview against an active editing tab, returning null when unchanged.
export function reconcileExternalPreviewForEditingTab<
  TTab extends {
    edit: WorkspaceFileEditState | null;
    status: { kind: string; preview?: WorkspaceFilePreview };
  },
>(
  tab: TTab,
  latest: WorkspaceFilePreview,
  capturedBaseSha: string | null,
): TTab | null {
  const unchanged =
    latest.kind === "text" &&
    !latest.truncated &&
    latest.editable &&
    latest.contentSha256 !== null &&
    latest.contentSha256 === capturedBaseSha;
  if (unchanged) {
    const extensionChanged =
      tab.status.kind === "ready" &&
      tab.status.preview?.kind === "text" &&
      tab.status.preview.extension !== latest.extension;
    const conflictCleared = Boolean(tab.edit?.conflict);
    if (!extensionChanged && !conflictCleared) {
      return null;
    }
    return {
      ...tab,
      ...(extensionChanged
        ? {
            status: {
              kind: "ready",
              preview: latest,
              payloadBytes: previewPayloadBytes(latest),
            },
          }
        : {}),
      ...(conflictCleared && tab.edit
        ? { edit: { ...tab.edit, conflict: false } }
        : {}),
    };
  }
  if (isTabDirty(tab)) {
    return tab.edit ? { ...tab, edit: { ...tab.edit, conflict: true } } : null;
  }
  return {
    ...tab,
    status: {
      kind: "ready",
      preview: latest,
      payloadBytes: previewPayloadBytes(latest),
    },
    edit: isPreviewEditable(latest) ? createEditStateFromPreview(latest) : null,
  };
}

// Updates a tab after a successful atomic write while preserving any newer keystrokes typed mid-flight.
export function applySavedPreviewToTab<
  TTab extends { edit: WorkspaceFileEditState | null; status: unknown },
>(
  tab: TTab,
  updated: WorkspaceFilePreview,
  sentContent: string,
  payloadBytes: number,
): TTab {
  return {
    ...tab,
    status: { kind: "ready", preview: updated, payloadBytes },
    edit:
      tab.edit && updated.kind === "text"
        ? {
            ...tab.edit,
            draftContent:
              tab.edit.draftContent === sentContent
                ? updated.content
                : tab.edit.draftContent,
            baseContent: updated.content,
            baseSha256: updated.contentSha256,
            baseModifiedUnixMs: updated.modifiedUnixMs,
            editEpoch: allocEditEpoch(),
            saving: false,
            saveError: null,
            conflict: false,
          }
        : null,
  };
}

export type PreviewEditDisabledReasonKey =
  | "files.editDisabledNonUtf8"
  | "files.editDisabledTruncated"
  | "files.editDisabledReadOnly"
  | "files.editDisabledBinary"
  | "files.editDisabledImage"
  | "files.editDisabledDocument";

// Resolves the i18n key explaining why a classified file preview cannot enter inline edit mode.
export function resolvePreviewEditDisabledReason(
  classified: ClassifiedFilePreview | null,
): PreviewEditDisabledReasonKey | null {
  if (!classified) return null;
  if (classified.kind === "binary") return "files.editDisabledBinary";
  if (classified.kind === "image" || classified.kind === "too_large_image") {
    return "files.editDisabledImage";
  }
  if (
    classified.kind === "document" ||
    classified.kind === "too_large_document"
  ) {
    return "files.editDisabledDocument";
  }
  if (classified.encoding) return "files.editDisabledNonUtf8";
  if (classified.truncated) return "files.editDisabledTruncated";
  if (!classified.editable) return "files.editDisabledReadOnly";
  return null;
}

type EvictablePreviewTab = {
  relativePath: string;
  lastUsed: number;
  edit: WorkspaceFileEditState | null;
  status: { kind: string; payloadBytes?: number };
};

type EvictablePreviewRoot<TTab extends EvictablePreviewTab> = {
  tabs: TTab[];
  activeTabPath: string | null;
};

// Returns whether opening `relativePath` under `rootKey` fits within the global tab cap without evicting dirty drafts.
export function hasAvailableFileTabSlot<TTab extends EvictablePreviewTab>(
  byRoot: Record<string, EvictablePreviewRoot<TTab>>,
  rootKey: string,
  relativePath: string,
  maxTabs = MAX_FILE_PREVIEW_TABS,
): boolean {
  if (byRoot[rootKey]?.tabs.some((tab) => tab.relativePath === relativePath)) {
    return true;
  }
  const allTabs = Object.values(byRoot).flatMap((root) => root.tabs);
  if (allTabs.length < maxTabs) return true;
  return allTabs.some((tab) => isTabEvictable(tab));
}

// Evicts least-recently selected inactive clean preview payloads (clearing clean edit buffers) past the byte cap.
export function evictExcessPreviewPayloads<
  TTab extends EvictablePreviewTab,
  TRoot extends EvictablePreviewRoot<TTab>,
>(
  byRoot: Record<string, TRoot>,
  activeRootKey: string | null,
  maxPayloadBytes = MAX_FILE_PREVIEW_PAYLOAD_BYTES,
): Record<string, TRoot> {
  const ready = Object.entries(byRoot).flatMap(([rootKey, root]) =>
    root.tabs
      .filter((tab) => tab.status.kind === "ready")
      .map((tab) => ({ rootKey, tab })),
  );
  let bytes = ready.reduce(
    (total, { tab }) => total + (tab.status.payloadBytes ?? 0),
    0,
  );
  if (bytes <= maxPayloadBytes) return byRoot;
  const inactive = ready
    .filter(
      ({ rootKey, tab }) =>
        isTabEvictable(tab) &&
        (rootKey !== activeRootKey ||
          tab.relativePath !== byRoot[rootKey].activeTabPath),
    )
    .sort((left, right) => left.tab.lastUsed - right.tab.lastUsed);
  let nextByRoot = byRoot;
  for (const { rootKey, tab } of inactive) {
    if (bytes <= maxPayloadBytes) break;
    bytes -= tab.status.payloadBytes ?? 0;
    const root = nextByRoot[rootKey];
    nextByRoot = {
      ...nextByRoot,
      [rootKey]: {
        ...root,
        tabs: root.tabs.map((current) =>
          current.relativePath === tab.relativePath
            ? { ...current, edit: null, status: { kind: "evicted" } }
            : current,
        ),
      },
    };
  }
  return nextByRoot;
}

// Selects the least-recently used clean tab eligible for eviction when the global tab cap is reached.
export function findOldestEvictableTab<TTab extends EvictablePreviewTab>(
  byRoot: Record<string, EvictablePreviewRoot<TTab>>,
): { rootKey: string; tab: TTab } | undefined {
  const evictable = Object.entries(byRoot).flatMap(([rootKey, root]) =>
    root.tabs
      .filter((tab) => isTabEvictable(tab))
      .map((tab) => ({ rootKey, tab })),
  );
  return minBy(evictable, (entry) => entry.tab.lastUsed);
}

// Updates one existing tab within a root map cleanly without mutating sibling roots.
export function updatePreviewTab<
  TRoot extends { tabs: Array<{ relativePath: string }> },
>(
  byRoot: Record<string, TRoot>,
  rootKey: string,
  relativePath: string,
  change: (tab: TRoot["tabs"][number]) => TRoot["tabs"][number],
): Record<string, TRoot> {
  const root = byRoot[rootKey];
  if (!root) return byRoot;
  return {
    ...byRoot,
    [rootKey]: {
      ...root,
      tabs: root.tabs.map((tab) =>
        tab.relativePath === relativePath ? change(tab) : tab,
      ),
    },
  };
}

// Removes one tab and releases its root bucket when the final tab closes.
export function removePreviewTab<
  TTab extends { relativePath: string },
  TRoot extends { tabs: TTab[]; activeTabPath: string | null },
>(
  byRoot: Record<string, TRoot>,
  rootKey: string,
  relativePath: string,
): Record<string, TRoot> {
  const root = byRoot[rootKey];
  if (!root) return byRoot;
  const index = root.tabs.findIndex((tab) => tab.relativePath === relativePath);
  if (index === -1) return byRoot;
  const tabs = root.tabs.filter((tab) => tab.relativePath !== relativePath);
  const next = { ...byRoot };
  if (tabs.length === 0) delete next[rootKey];
  else
    next[rootKey] = {
      ...root,
      tabs,
      activeTabPath:
        root.activeTabPath === relativePath
          ? tabs[Math.min(index, tabs.length - 1)].relativePath
          : root.activeTabPath,
    };
  return next;
}

// Rewrites `candidate` if it equals `fromPath` or descends from `fromPath/`, returning null when unchanged.
export function remapRelativePathPrefix(
  candidate: string,
  fromPath: string,
  toPath: string,
): string | null {
  if (candidate === fromPath) return toPath;
  if (candidate.startsWith(`${fromPath}/`)) {
    return `${toPath}${candidate.slice(fromPath.length)}`;
  }
  return null;
}

// Returns whether `candidate` equals `targetPath` or descends from `targetPath/`.
export function matchesRelativePathOrDescendant(
  candidate: string,
  targetPath: string,
): boolean {
  return candidate === targetPath || candidate.startsWith(`${targetPath}/`);
}

// Extracts a lowercase leaf extension from a POSIX relative path, or null when absent.
function pathExtension(relativePath: string): string | null {
  const leaf = relativePath.split("/").pop() ?? relativePath;
  const dot = leaf.lastIndexOf(".");
  if (dot <= 0 || dot === leaf.length - 1) return null;
  return leaf.slice(dot + 1).toLowerCase();
}

// Retargets open preview tabs in one execution root after a file or directory rename, returning
// renamed pairs and paths needing reload (in-flight loads or extension changes).
export function retargetPreviewRootPaths<
  TTab extends {
    relativePath: string;
    status: { kind: string; preview?: WorkspaceFilePreview };
  },
  TRoot extends { tabs: TTab[]; activeTabPath: string | null },
>(
  byRoot: Record<string, TRoot>,
  rootKey: string,
  fromPath: string,
  toPath: string,
): {
  byRoot: Record<string, TRoot>;
  remappedPaths: Array<{ from: string; to: string }>;
  reloadPaths: string[];
} {
  const root = byRoot[rootKey];
  if (!root || fromPath === toPath) {
    return { byRoot, remappedPaths: [], reloadPaths: [] };
  }
  const remappedPaths: Array<{ from: string; to: string }> = [];
  const reloadPaths: string[] = [];
  const nextTabs = root.tabs.map((tab) => {
    const remapped = remapRelativePathPrefix(
      tab.relativePath,
      fromPath,
      toPath,
    );
    if (!remapped) return tab;
    remappedPaths.push({ from: tab.relativePath, to: remapped });
    const extChanged =
      pathExtension(tab.relativePath) !== pathExtension(remapped);
    if (
      tab.status.kind === "loading" ||
      (tab.status.kind === "ready" && extChanged)
    ) {
      reloadPaths.push(remapped);
    }
    const nextStatus =
      tab.status.kind === "ready" && tab.status.preview
        ? {
            ...tab.status,
            preview: { ...tab.status.preview, relativePath: remapped },
          }
        : tab.status;
    return { ...tab, relativePath: remapped, status: nextStatus };
  });
  const nextActive = root.activeTabPath
    ? (remapRelativePathPrefix(root.activeTabPath, fromPath, toPath) ??
      root.activeTabPath)
    : null;
  if (remappedPaths.length === 0 && nextActive === root.activeTabPath) {
    return { byRoot, remappedPaths, reloadPaths };
  }
  return {
    remappedPaths,
    reloadPaths,
    byRoot: {
      ...byRoot,
      [rootKey]: { ...root, tabs: nextTabs, activeTabPath: nextActive },
    },
  };
}

// Removes preview tabs in one execution root matching a trashed file or directory subtree,
// pruning the execution-root entry once its last tab closes.
export function removePreviewRootPaths<
  TTab extends { relativePath: string },
  TRoot extends { tabs: TTab[]; activeTabPath: string | null },
>(
  byRoot: Record<string, TRoot>,
  rootKey: string,
  targetPath: string,
): { byRoot: Record<string, TRoot>; removedPaths: string[] } {
  const root = byRoot[rootKey];
  if (!root) return { byRoot, removedPaths: [] };
  const removedPaths: string[] = [];
  const nextTabs = root.tabs.filter((tab) => {
    if (matchesRelativePathOrDescendant(tab.relativePath, targetPath)) {
      removedPaths.push(tab.relativePath);
      return false;
    }
    return true;
  });
  if (removedPaths.length === 0) return { byRoot, removedPaths };
  if (nextTabs.length === 0) {
    const nextByRoot = { ...byRoot };
    delete nextByRoot[rootKey];
    return { byRoot: nextByRoot, removedPaths };
  }
  const activeRemoved =
    root.activeTabPath !== null &&
    matchesRelativePathOrDescendant(root.activeTabPath, targetPath);
  return {
    removedPaths,
    byRoot: {
      ...byRoot,
      [rootKey]: {
        ...root,
        tabs: nextTabs,
        activeTabPath: activeRemoved
          ? (nextTabs[nextTabs.length - 1]?.relativePath ?? null)
          : root.activeTabPath,
      },
    },
  };
}
