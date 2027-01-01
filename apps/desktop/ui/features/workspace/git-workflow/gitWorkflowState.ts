/**
 * Shared types, initial state snapshots, localized feedback helpers, and commit-guard error mappers
 * for `gitWorkflowStore`.
 */
import type {
  GitBranchListResult,
  GitPushBranchResult,
  GitPushPreview,
} from "@pamu/contracts";
import i18n, { type TranslationKey, type TranslationParams } from "@/i18n";
import { appQueryClient } from "@/lib/queryClient";
import { appToast, THREADS_QUERY_KEY, WORKSPACES_QUERY_KEY } from "@/state";
import type {
  CommitPushPartialState,
  GitPushFailureState,
} from "./gitPushModel";
import type {
  CommitSubmitBlockReason,
  GitSwitchAssistContext,
} from "./gitWorkflowModel";

export type SwitchAssistStep = "blocked" | "commit" | "retry-switch";

export interface GitWorkflowDataState {
  workspaceId: string | null;
  worktreePath: string | null;
  rootKey: string | null;
  syncedRevision: number;
  syncedBranch: string | null;

  branchesResult: GitBranchListResult | null;
  loadingBranches: boolean;
  branchesError: string | null;
  mutationPending: boolean;

  createBranchOpen: boolean;
  createBranchName: string;
  createBranchErrorKey: TranslationKey | null;
  createBranchErrorDetail: string | null;

  deleteBranchTarget: string | null;
  deleteBranchForceRequired: boolean;
  deleteBranchErrorKey: TranslationKey | null;
  deleteBranchErrorDetail: string | null;

  switchAssistStep: SwitchAssistStep | null;
  switchAssistContext: GitSwitchAssistContext | null;
  switchAssistCommitDraft: string;
  switchAssistErrorKey: TranslationKey | null;
  switchAssistError: string | null;

  commitDialogOpen: boolean;
  commitAmend: boolean;
  commitIncludeUnstaged: boolean;
  commitConfirmDefaultBranch: boolean;
  commitMessageDraft: string;
  commitGeneratingMessage: boolean;
  commitGenerationRequestId: string | null;
  commitGenerationError: string | null;
  commitErrorKey: TranslationKey | null;
  commitError: string | null;
  commitPushPartial: CommitPushPartialState | null;

  pushDialogOpen: boolean;
  pushPreviewLoading: boolean;
  pushPreview: GitPushPreview | null;
  pushPreviewError: string | null;
  pushPreviewErrorId: string | null;
  selectedRemote: string | null;
  confirmDefaultBranch: boolean;
  pushing: boolean;
  cancellingPush: boolean;
  activePushOperationId: string | null;
  pushResult: GitPushBranchResult | null;
  pushFailure: GitPushFailureState | null;
}

export interface GitWorkflowStoreState extends GitWorkflowDataState {
  syncWorkspaceGitSnapshot: (params: {
    workspaceId: string | null;
    worktreePath?: string | null;
    rootKey?: string | null;
    revision: number;
    currentBranch: string | null;
  }) => void;
  loadBranches: (options?: { force?: boolean }) => Promise<void>;
  requestSwitchBranch: (branchName: string) => Promise<boolean>;

  openCreateBranchDialog: () => void;
  closeCreateBranchDialog: () => void;
  setCreateBranchName: (name: string) => void;
  submitCreateBranch: () => Promise<boolean>;

  openDeleteBranchDialog: (branchName: string) => void;
  closeDeleteBranchDialog: () => void;
  submitDeleteBranch: (force?: boolean) => Promise<boolean>;

  proceedSwitchAssistToCommit: () => void;
  backSwitchAssistToBlocked: () => void;
  closeSwitchAssistDialog: () => void;
  setSwitchAssistCommitMessage: (message: string) => void;
  submitSwitchAssistCommit: () => Promise<boolean>;
  retrySwitchAssistBranch: () => Promise<boolean>;

  openCommitDialog: () => void;
  closeCommitDialog: (options?: { clearDraft?: boolean }) => void;
  setCommitMessage: (message: string) => void;
  setCommitAmend: (amend: boolean) => void;
  setCommitIncludeUnstaged: (includeUnstaged: boolean) => void;
  setCommitConfirmDefaultBranch: (confirmed: boolean) => void;
  generateCommitMessage: () => Promise<boolean>;
  cancelCommitMessageGeneration: () => Promise<void>;
  submitCommit: () => Promise<boolean>;
  submitCommitAndPush: () => Promise<boolean>;
  retryCommitPush: () => Promise<boolean>;
  openPushDialogFromCommitPartial: () => Promise<void>;

  openPushDialog: (options?: {
    remoteOverride?: string | null;
    preserveFailure?: GitPushFailureState | null;
  }) => Promise<void>;
  closePushDialog: () => void;
  refreshPushPreview: (remoteOverride?: string | null) => Promise<void>;
  selectPushRemote: (remoteName: string) => Promise<void>;
  setConfirmDefaultBranch: (confirmed: boolean) => void;
  switchFromPushToCreateBranch: () => void;
  submitPush: () => Promise<boolean>;
  cancelActivePush: () => Promise<boolean>;

  reset: () => void;
}

export const EMPTY_SWITCH_ASSIST_STATE = {
  switchAssistStep: null,
  switchAssistContext: null,
  switchAssistCommitDraft: "",
  switchAssistErrorKey: null,
  switchAssistError: null,
} as const;

export const EMPTY_PUSH_STATE = {
  pushDialogOpen: false,
  pushPreviewLoading: false,
  pushPreview: null,
  pushPreviewError: null,
  pushPreviewErrorId: null,
  selectedRemote: null,
  confirmDefaultBranch: false,
  pushing: false,
  cancellingPush: false,
  activePushOperationId: null,
  pushResult: null,
  pushFailure: null,
} as const;

export const INITIAL_GIT_WORKFLOW_STATE: GitWorkflowDataState = {
  workspaceId: null,
  worktreePath: null,
  rootKey: null,
  syncedRevision: 0,
  syncedBranch: null,

  branchesResult: null,
  loadingBranches: false,
  branchesError: null,
  mutationPending: false,

  createBranchOpen: false,
  createBranchName: "",
  createBranchErrorKey: null,
  createBranchErrorDetail: null,

  deleteBranchTarget: null,
  deleteBranchForceRequired: false,
  deleteBranchErrorKey: null,
  deleteBranchErrorDetail: null,

  ...EMPTY_SWITCH_ASSIST_STATE,

  commitDialogOpen: false,
  commitAmend: false,
  commitIncludeUnstaged: false,
  commitConfirmDefaultBranch: false,
  commitMessageDraft: "",
  commitGeneratingMessage: false,
  commitGenerationRequestId: null,
  commitGenerationError: null,
  commitErrorKey: null,
  commitError: null,
  commitPushPartial: null,

  ...EMPTY_PUSH_STATE,
};

// Maps every commit-submit guard block reason to a localized static i18n key (null only when already pending).
export function commitBlockReasonToErrorKey(
  reason: CommitSubmitBlockReason | null,
): TranslationKey | null {
  switch (reason) {
    case "missing_identity":
      return "git.commitIdentityMissing";
    case "conflicts_present":
      return "git.errorConflictsPresent";
    case "operation_in_progress":
      return "git.errorOperationInProgress";
    case "no_head_commit":
      return "git.commitAmendDisabledUnborn";
    case "empty_message":
      return "git.commitMessageRequired";
    case "no_changes":
      return "git.commitNoChangesInScope";
    case "unavailable":
      return "git.errorBranchMutationGeneric";
    default:
      return null;
  }
}

// Emits a localized success toast for a settled Git workflow mutation.
export function notifyGitWorkflowSuccess(
  i18nKey: TranslationKey,
  params?: TranslationParams,
): void {
  const message = params ? i18n.t(i18nKey, params) : i18n.t(i18nKey);
  appToast.success(String(message));
}

// Emits a localized error toast for a failed Git workflow mutation.
export function notifyGitWorkflowError(
  i18nKey: TranslationKey | null,
  detail: string | null,
  params?: TranslationParams,
): void {
  const message = i18nKey
    ? params
      ? i18n.t(i18nKey, params)
      : i18n.t(i18nKey)
    : (detail ?? i18n.t("git.errorBranchMutationGeneric"));
  appToast.error(String(message));
}

// Invalidates cached workspace and thread metadata queries after a Git mutation settles.
export function invalidateGitWorkflowQueries(): void {
  void appQueryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
  void appQueryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY });
}
