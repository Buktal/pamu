/**
 * Pure bidirectional conversion and pre-save validation helpers adapting `HomeHeaderControls`
 * and `ComposerTray` for scheduled task prompt editing inside `features/shell/schedules/`.
 */

import type { ScheduledTaskWorktreeConfig } from "@pamu/contracts";
import type { TFunction } from "i18next";
import type { SchedulePromptComposerValue } from "@/features/schedules";
import { validateReferencesBeforeSubmit } from "@/features/threads/composer-editor/validateReferencesBeforeSubmit";
import {
  type HomeWorktreeSelection,
  validateWorktreeCustomBranchName,
} from "@/features/workspace/worktree-creation";

// Converts persisted `ScheduledTaskWorktreeConfig` into `HomeHeaderControls` selection state.
export function worktreeConfigToSelection(
  config: ScheduledTaskWorktreeConfig,
): HomeWorktreeSelection {
  if (config.mode === "existing_worktree") {
    return {
      enabled: true,
      mode: "existing",
      worktreePath: config.worktreePath,
    };
  }
  if (config.mode === "new_worktree") {
    return {
      enabled: true,
      mode: "new",
      startRef: config.startRef,
      branchName: config.branchName ?? "",
    };
  }
  return { enabled: false };
}

// Converts `HomeHeaderControls` selection state into persisted `ScheduledTaskWorktreeConfig`.
export function selectionToWorktreeConfig(
  selection: HomeWorktreeSelection,
): ScheduledTaskWorktreeConfig {
  if (!selection.enabled) {
    return { mode: "workspace_root" };
  }
  if (selection.mode === "existing") {
    if (!selection.worktreePath) {
      return { mode: "workspace_root" };
    }
    return {
      mode: "existing_worktree",
      worktreePath: selection.worktreePath,
    };
  }
  const trimmed = selection.branchName.trim();
  return {
    mode: "new_worktree",
    startRef: selection.startRef,
    branchName: trimmed.length > 0 ? trimmed : null,
  };
}

// Validates optional custom branch names and structured `@` references before saving a task.
export async function validateScheduleComposerDraft(params: {
  value: SchedulePromptComposerValue;
  applyValidations?: (
    validations: readonly import("@pamu/contracts").WorkspaceReferenceValidation[],
  ) => number;
  t: TFunction;
}): Promise<string | null> {
  const { value, applyValidations, t } = params;
  if (value.worktreeConfig.mode === "new_worktree") {
    const branchCheck = validateWorktreeCustomBranchName(
      value.worktreeConfig.branchName ?? "",
    );
    if (!branchCheck.ok) {
      return branchCheck.reason === "reserved"
        ? t("worktreeFlow.customBranchReserved")
        : branchCheck.reason === "too_long"
          ? t("worktreeFlow.customBranchTooLong")
          : t("worktreeFlow.customBranchInvalidChars");
    }
  }

  const references = value.richDraft?.references ?? [];
  if (references.length > 0 && value.workspaceId) {
    const worktreePath =
      value.worktreeConfig.mode === "existing_worktree"
        ? value.worktreeConfig.worktreePath
        : null;
    const refCheck = await validateReferencesBeforeSubmit({
      workspaceId: value.workspaceId,
      worktreePath,
      references,
      applyValidations: applyValidations ?? (() => 0),
    });
    if (!refCheck.ok) {
      return t("composer.invalidReferencesBlocked", {
        count: refCheck.invalidCount,
      });
    }
  }
  return null;
}
