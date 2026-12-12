/**
 * Shared types, initial state snapshots, and commit-guard error mappers for `gitWorkflowStore`.
 */
import type {
  GitBranchListResult,
  GitBranchMutationResult,
  GitCommitRequest,
  GitCommitResult,
  GitPushBranchRequest,
  GitPushBranchResult,
  GitPushPreview,
  GitPushPreviewRequest,
  PullRequestSnapshot,
} from "@pamu/contracts";
import type { TranslationKey, TranslationParams } from "@/i18n";
import type {
  CommitPushPartialState,
  GitPushFailureState,
} from "./gitPushModel";
import type {
  CommitSubmitBlockReason,
  GitSwitchAssistContext,
} from "./gitWorkflowModel";

export type SwitchAssistStep = "blocked" | "commit" | "retry-switch";

export interface GitWorkflowTransport {
  listGitBranches: (
    workspaceId: string,
    worktreePath?: string | null,
  ) => Promise<GitBranchListResult>;
  switchGitBranch: (params: {
    workspaceId: string;
    branchName: string;
    worktreePath?: string | null;
  }) => Promise<GitBranchMutationResult>;
  createGitBranch: (params: {
    workspaceId: string;
    branchName: string;
    startPoint?: string | null;
    worktreePath?: string | null;
  }) => Promise<GitBranchMutationResult>;
  commitGitChanges: (request: GitCommitRequest) => Promise<GitCommitResult>;
  previewGitPush?: (request: GitPushPreviewRequest) => Promise<GitPushPreview>;
  pushGitBranch?: (
    request: GitPushBranchRequest,
  ) => Promise<GitPushBranchResult>;
  cancelGitPush?: (operationId: string) => Promise<boolean>;
}

export interface GitWorkflowCallbacks {
  onSuccessNotice?: (
    i18nKey: TranslationKey,
    params?: TranslationParams,
  ) => void;
  onErrorFeedback?: (
    i18nKey: TranslationKey | null,
    detail: string | null,
    params?: TranslationParams,
  ) => void;
  onMutationSettled?: () => void;
}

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

  switchAssistStep: SwitchAssistStep | null;
  switchAssistContext: GitSwitchAssistContext | null;
  switchAssistCommitDraft: string;
  switchAssistErrorKey: TranslationKey | null;
  switchAssistError: string | null;

  commitDialogOpen: boolean;
  commitIncludeUnstaged: boolean;
  commitMessageDraft: string;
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

  activeBranchPullRequest: PullRequestSnapshot | null;
}

export interface GitWorkflowStoreState extends GitWorkflowDataState {
  setCallbacks: (callbacks: GitWorkflowCallbacks) => void;
  syncWorkspaceGitSnapshot: (params: {
    workspaceId: string | null;
    worktreePath?: string | null;
    rootKey?: string | null;
    revision: number;
    currentBranch: string | null;
  }) => void;
  setActiveBranchPullRequest: (pr: PullRequestSnapshot | null) => void;
  loadBranches: (options?: { force?: boolean }) => Promise<void>;
  requestSwitchBranch: (branchName: string) => Promise<boolean>;

  openCreateBranchDialog: () => void;
  closeCreateBranchDialog: () => void;
  setCreateBranchName: (name: string) => void;
  submitCreateBranch: () => Promise<boolean>;

  proceedSwitchAssistToCommit: () => void;
  backSwitchAssistToBlocked: () => void;
  closeSwitchAssistDialog: () => void;
  setSwitchAssistCommitMessage: (message: string) => void;
  submitSwitchAssistCommit: () => Promise<boolean>;
  retrySwitchAssistBranch: () => Promise<boolean>;

  openCommitDialog: () => void;
  closeCommitDialog: (options?: { clearDraft?: boolean }) => void;
  setCommitMessage: (message: string) => void;
  setCommitIncludeUnstaged: (includeUnstaged: boolean) => void;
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

  ...EMPTY_SWITCH_ASSIST_STATE,

  commitDialogOpen: false,
  commitIncludeUnstaged: false,
  commitMessageDraft: "",
  commitErrorKey: null,
  commitError: null,
  commitPushPartial: null,

  ...EMPTY_PUSH_STATE,

  activeBranchPullRequest: null,
};

// Maps every commit-submit guard block reason to a localized static i18n key (null only when already pending).
export function commitBlockReasonToErrorKey(
  reason: CommitSubmitBlockReason | null,
): TranslationKey | null {
  switch (reason) {
    case "write_lease_busy":
      return "git.errorWriteLeaseBusy";
    case "missing_identity":
      return "git.commitIdentityMissing";
    case "conflicts_present":
      return "git.errorConflictsPresent";
    case "operation_in_progress":
      return "git.errorOperationInProgress";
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
