/**
 * Single drag-and-drop router for composer inputs unifying Tauri native OS drops and HTML5 DOM drops.
 * Enforces one consistent policy: in-workspace paths are deduplicated and validated against Rust's
 * Workspace Path Boundary on drop (resolving exact file/directory kind and highlighting invalid paths
 * immediately), while external paths or browser files route to managed attachment staging when allowed.
 */

import type {
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { validateWorkspaceReferences } from "@/agent/client";
import { normalizeWorkspaceRelativePath } from "@/features/threads/composer-editor/referenceMarkdown";
import { resolveDroppedWorkspacePaths } from "@/features/threads/composer-editor/tokenTriggers";

export type ComposerDropPayload =
  | { kind: "paths"; paths: readonly string[] }
  | { kind: "transfer"; paths: readonly string[]; files: readonly File[] };

export interface ComposerDropRouterDeps {
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  allowWorkspaceDrops?: boolean;
  allowAttachmentDrops?: boolean;
  insertWorkspaceReference?: (reference: WorkspaceReference) => void;
  applyReferenceValidations?: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  enqueueLocalPaths: (paths: readonly string[]) => void;
  stageBrowserFiles: (files: readonly File[]) => Promise<void> | void;
  validateReferences?: typeof validateWorkspaceReferences;
}

export interface ComposerDropOutcome {
  insertedReferences: WorkspaceReference[];
  invalidReferenceCount: number;
  enqueuedLocalPaths: string[];
  stagedBrowserFileCount: number;
}

// Extracts candidate filesystem paths from a browser/WebView DragEvent DataTransfer payload.
export function extractDroppedPathsFromTransfer(
  dataTransfer: Pick<DataTransfer, "getData" | "files">,
): string[] {
  const paths: string[] = [];
  const uriList = dataTransfer.getData("text/uri-list");
  if (uriList) {
    for (const line of uriList.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) {
        paths.push(trimmed);
      }
    }
  }
  const plainText = dataTransfer.getData("text/plain");
  if (plainText && paths.length === 0) {
    for (const line of plainText.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) {
        paths.push(trimmed);
      }
    }
  }
  for (const file of Array.from(dataTransfer.files)) {
    const hostPath = (file as File & { path?: unknown }).path;
    if (typeof hostPath === "string" && hostPath.trim().length > 0) {
      paths.push(hostPath.trim());
    }
  }
  return paths;
}

// Checks whether an HTML5 drop carries files, URI lists, or workspace-resolvable paths so normal text drags stay untouched.
export function shouldInterceptHtmlDrop(params: {
  dataTransfer: Pick<DataTransfer, "getData" | "files" | "types">;
  workspacePath: string | null;
}): boolean {
  if (params.dataTransfer.files.length > 0) return true;
  if (params.dataTransfer.types?.includes("text/uri-list")) return true;
  if (!params.workspacePath) return false;
  const rawPaths = extractDroppedPathsFromTransfer(params.dataTransfer);
  return (
    resolveDroppedWorkspacePaths(rawPaths, params.workspacePath).length > 0
  );
}

// Partitions and deduplicates dropped filesystem paths into in-workspace reference candidates and external paths.
function partitionDroppedPaths(
  rawPaths: readonly string[],
  workspacePath: string | null,
): { workspaceCandidates: WorkspaceReference[]; externalPaths: string[] } {
  const seenWorkspace = new Set<string>();
  const seenExternal = new Set<string>();
  const workspaceCandidates: WorkspaceReference[] = [];
  const externalPaths: string[] = [];

  for (const rawPath of rawPaths) {
    const matched = workspacePath
      ? resolveDroppedWorkspacePaths([rawPath], workspacePath)
      : [];
    if (matched.length > 0) {
      for (const candidate of matched) {
        const key = normalizeWorkspaceRelativePath(candidate.relativePath);
        if (!seenWorkspace.has(key)) {
          seenWorkspace.add(key);
          workspaceCandidates.push(candidate);
        }
      }
    } else if (!seenExternal.has(rawPath)) {
      seenExternal.add(rawPath);
      externalPaths.push(rawPath);
    }
  }
  return { workspaceCandidates, externalPaths };
}

// Filters browser File objects to exclude files whose host path already matched an in-workspace reference.
function filterExternalBrowserFiles(
  files: readonly File[],
  workspacePath: string | null,
  hasWorkspaceCandidates: boolean,
): File[] {
  if (files.length === 0) return [];
  if (!hasWorkspaceCandidates || !workspacePath) return [...files];

  const externalFiles: File[] = [];
  let sawAnyHostPath = false;
  for (const file of files) {
    const hostPath = (file as File & { path?: unknown }).path;
    if (typeof hostPath === "string" && hostPath.trim().length > 0) {
      sawAnyHostPath = true;
      if (
        resolveDroppedWorkspacePaths([hostPath.trim()], workspacePath)
          .length === 0
      ) {
        externalFiles.push(file);
      }
    }
  }
  // When the WebView does not expose `file.path`, avoid duplicating files already inserted via `text/uri-list`.
  return sawAnyHostPath ? externalFiles : [];
}

// Validates in-workspace dropped paths via Rust and inserts them with authoritative file/directory kind.
async function insertValidatedWorkspaceCandidates(
  candidates: readonly WorkspaceReference[],
  deps: ComposerDropRouterDeps,
): Promise<{
  insertedReferences: WorkspaceReference[];
  invalidReferenceCount: number;
}> {
  const insert = deps.insertWorkspaceReference;
  if (!insert || candidates.length === 0) {
    return { insertedReferences: [], invalidReferenceCount: 0 };
  }

  const workspaceId = deps.workspaceId?.trim() ?? "";
  if (workspaceId.length === 0) {
    const insertedReferences: WorkspaceReference[] = [];
    for (const candidate of candidates) {
      insert(candidate);
      insertedReferences.push(candidate);
    }
    return { insertedReferences, invalidReferenceCount: 0 };
  }

  const validator = deps.validateReferences ?? validateWorkspaceReferences;
  const insertedReferences: WorkspaceReference[] = [];
  let invalidReferenceCount = 0;

  try {
    const validations = await validator({
      workspaceId,
      worktreePath: deps.worktreePath ?? null,
      references: [...candidates],
    });
    const validationByPath = new Map(
      validations.map((item) => [
        normalizeWorkspaceRelativePath(item.relativePath),
        item,
      ]),
    );
    for (const candidate of candidates) {
      const validated = validationByPath.get(
        normalizeWorkspaceRelativePath(candidate.relativePath),
      );
      const resolved: WorkspaceReference = {
        relativePath: candidate.relativePath,
        label: candidate.label,
        kind: validated?.kind ?? candidate.kind,
      };
      insert(resolved);
      insertedReferences.push(resolved);
    }
    invalidReferenceCount = validations.filter((item) => !item.valid).length;
    if (invalidReferenceCount > 0) {
      deps.applyReferenceValidations?.(validations);
    }
  } catch {
    // Fail open on transient drop-time IPC errors; ADR 0006 pre-submit Rust validation remains the authoritative gate.
    for (const candidate of candidates) {
      insert(candidate);
      insertedReferences.push(candidate);
    }
  }

  return { insertedReferences, invalidReferenceCount };
}

// Routes either a Tauri native OS drop or an HTML5 drop through one unified workspace/attachment policy.
export async function routeComposerDrop(
  payload: ComposerDropPayload,
  deps: ComposerDropRouterDeps,
): Promise<ComposerDropOutcome> {
  const allowWorkspaceDrops = deps.allowWorkspaceDrops ?? true;
  const allowAttachmentDrops = deps.allowAttachmentDrops ?? true;
  const canInsertWorkspaceRefs =
    allowWorkspaceDrops &&
    Boolean(deps.workspacePath) &&
    Boolean(deps.insertWorkspaceReference);

  const { workspaceCandidates, externalPaths } = canInsertWorkspaceRefs
    ? partitionDroppedPaths(payload.paths, deps.workspacePath)
    : { workspaceCandidates: [], externalPaths: [...payload.paths] };

  const { insertedReferences, invalidReferenceCount } =
    workspaceCandidates.length > 0
      ? await insertValidatedWorkspaceCandidates(workspaceCandidates, deps)
      : { insertedReferences: [], invalidReferenceCount: 0 };

  if (payload.kind === "paths") {
    const toEnqueue = allowAttachmentDrops ? externalPaths : [];
    if (toEnqueue.length > 0) {
      deps.enqueueLocalPaths(toEnqueue);
    }
    return {
      insertedReferences,
      invalidReferenceCount,
      enqueuedLocalPaths: toEnqueue,
      stagedBrowserFileCount: 0,
    };
  }

  const externalFiles = allowAttachmentDrops
    ? filterExternalBrowserFiles(
        payload.files,
        deps.workspacePath,
        workspaceCandidates.length > 0,
      )
    : [];
  if (externalFiles.length > 0) {
    await deps.stageBrowserFiles(externalFiles);
  }
  return {
    insertedReferences,
    invalidReferenceCount,
    enqueuedLocalPaths: [],
    stagedBrowserFileCount: externalFiles.length,
  };
}
