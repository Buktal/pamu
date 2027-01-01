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

// Counts retained display content rather than the original disk size of truncated previews.
export function previewPayloadBytes(preview: WorkspaceFilePreview): number {
  if (preview.kind === "text") return utf8ByteLength(preview.content);
  if (preview.kind === "image" || preview.kind === "document") {
    return preview.dataBase64.length;
  }
  return 0;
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
  return preview !== null && preview.kind === "text" && !preview.truncated;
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
  | "files.editDisabledTruncated"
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
  if (classified.truncated) return "files.editDisabledTruncated";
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

// Retargets open preview tabs in one execution root after a file or directory rename.
export function retargetPreviewRootPaths<
  TTab extends { relativePath: string },
  TRoot extends { tabs: TTab[]; activeTabPath: string | null },
>(
  byRoot: Record<string, TRoot>,
  rootKey: string,
  fromPath: string,
  toPath: string,
): Record<string, TRoot> {
  const root = byRoot[rootKey];
  if (!root || fromPath === toPath) return byRoot;
  let changed = false;
  const nextTabs = root.tabs.map((tab) => {
    const remapped = remapRelativePathPrefix(
      tab.relativePath,
      fromPath,
      toPath,
    );
    if (!remapped) return tab;
    changed = true;
    return { ...tab, relativePath: remapped };
  });
  const nextActive = root.activeTabPath
    ? (remapRelativePathPrefix(root.activeTabPath, fromPath, toPath) ??
      root.activeTabPath)
    : null;
  if (!changed && nextActive === root.activeTabPath) return byRoot;
  return {
    ...byRoot,
    [rootKey]: { ...root, tabs: nextTabs, activeTabPath: nextActive },
  };
}

// Removes preview tabs in one execution root matching a trashed file or directory subtree.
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
