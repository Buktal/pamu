/**
 * Advisory pre-submit checker for structured `@` workspace references across HomeView and ThreadView.
 * Decorates missing, cross-root, or unreadable reference pills with non-blocking warning cues while
 * always allowing immediate submission and forwarding the original relative paths to the agent.
 */

import type {
  WorkspaceReference,
  WorkspaceReferenceValidation,
} from "@pamu/contracts";
import { validateWorkspaceReferences } from "@/agent/client";
import {
  isVirtualWorkspaceReferenceKind,
  normalizeWorkspaceRelativePath,
} from "./referenceMarkdown";

export interface PreSubmitReferenceValidationParams {
  workspaceId: string | null | undefined;
  worktreePath?: string | null;
  references: readonly WorkspaceReference[];
  applyValidations: (
    validations: readonly WorkspaceReferenceValidation[],
  ) => number;
  validator?: (params: {
    workspaceId: string;
    worktreePath?: string | null;
    references: WorkspaceReference[];
  }) => Promise<WorkspaceReferenceValidation[]>;
}

export interface PreSubmitReferenceAnnotationResult {
  references: WorkspaceReference[];
  warningCount: number;
  validations: WorkspaceReferenceValidation[];
}

// Checks structured workspace references for non-blocking pill cues and always preserves submission.
export async function annotateReferencesBeforeSubmit({
  workspaceId,
  worktreePath,
  references,
  applyValidations,
  validator = validateWorkspaceReferences,
}: PreSubmitReferenceValidationParams): Promise<PreSubmitReferenceAnnotationResult> {
  if (references.length === 0) {
    return { references: [], warningCount: 0, validations: [] };
  }

  const normalizedReferences = references.map((ref) => ({
    relativePath: normalizeWorkspaceRelativePath(ref.relativePath),
    label: ref.label,
    kind: ref.kind,
  }));

  const virtualValidations: WorkspaceReferenceValidation[] =
    normalizedReferences
      .filter((ref) => isVirtualWorkspaceReferenceKind(ref.kind))
      .map((ref) => ({
        relativePath: ref.relativePath,
        valid: true,
        kind: ref.kind,
        issue: null,
      }));
  const filesystemReferences = references.filter(
    (ref) => !isVirtualWorkspaceReferenceKind(ref.kind),
  );
  const normalizedFilesystemReferences = normalizedReferences.filter(
    (ref) => !isVirtualWorkspaceReferenceKind(ref.kind),
  );

  if (filesystemReferences.length === 0) {
    applyValidations(virtualValidations);
    return {
      references: normalizedReferences,
      warningCount: 0,
      validations: virtualValidations,
    };
  }

  const trimmedWorkspaceId = workspaceId?.trim() ?? "";
  if (trimmedWorkspaceId.length === 0) {
    const fsValidations: WorkspaceReferenceValidation[] =
      normalizedFilesystemReferences.map((ref) => ({
        relativePath: ref.relativePath,
        valid: false,
        kind: null,
        issue: "out_of_workspace",
      }));
    const validations = [...virtualValidations, ...fsValidations];
    const warningCount = Math.max(
      applyValidations(validations),
      fsValidations.length,
    );
    return {
      references: normalizedReferences,
      warningCount,
      validations,
    };
  }

  const validationPayload: {
    workspaceId: string;
    references: WorkspaceReference[];
    worktreePath?: string | null;
  } = {
    workspaceId: trimmedWorkspaceId,
    references: filesystemReferences.map((ref) => ({ ...ref })),
  };
  if (worktreePath !== undefined) {
    validationPayload.worktreePath = worktreePath;
  }

  let fsValidations: WorkspaceReferenceValidation[] = [];
  try {
    fsValidations = await validator(validationPayload);
  } catch {
    // Advisory checks fail open so transient IPC errors never block message submission.
    return {
      references: normalizedReferences,
      warningCount: 0,
      validations: virtualValidations,
    };
  }

  const validations = [...virtualValidations, ...fsValidations];
  const markedWarnings = applyValidations(validations);
  const failedCount = validations.filter((item) => !item.valid).length;
  const kindByPath = new Map(
    validations.map((item) => [
      normalizeWorkspaceRelativePath(item.relativePath),
      item.kind,
    ]),
  );

  return {
    references: normalizedReferences.map((ref) => ({
      ...ref,
      kind: kindByPath.get(ref.relativePath) ?? ref.kind,
    })),
    warningCount: Math.max(failedCount, markedWarnings),
    validations,
  };
}
