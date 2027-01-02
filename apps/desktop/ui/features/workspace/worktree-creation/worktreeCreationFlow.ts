/**
 * Headless orchestration flow for managed worktree thread creation, progress streaming,
 * cancellation, main-workspace fallback recovery, and missing-worktree branch rebuild.
 */

import type {
  CommandFailureCode,
  ProviderLaunchSpec,
  RebuildThreadWorktreeResult,
  Thread,
  ThreadWorktreeStrategy,
  TurnAttachmentMeta,
  Workspace,
  WorkspaceReference,
  WorktreeBootstrapSummary,
  WorktreeCreationRecord,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import {
  cancelWorktreeCreation,
  checkoutPullRequestWorktree,
  createThread,
  onWorktreeCreationProgress,
  rebuildThreadWorktree,
  sendTurn,
  setWorkspaceAutoRunWorktreeSetup,
  startWorktreeSetup,
  stopTerminal,
  waitWorktreeSetup,
} from "@/agent/client";
import { threadProjectionStore } from "@/agent/projection";
import { pullRequestStore } from "@/features/workspace/pull-requests";
import i18n, { extractErrorMessage, formatCommandFailureParts } from "@/i18n";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import {
  buildInstanceProviderSettings,
  getInstanceExecutablePath,
} from "@/lib/providerDescriptors";
import { appQueryClient } from "@/lib/queryClient";
import { deduplicateSkillReferences } from "@/lib/skillUtils";
import {
  ARCHIVED_THREADS_QUERY_KEY,
  appToast,
  type ComposerRichDraftPayload,
  clampGlobalSeedPermissionMode,
  THREADS_QUERY_KEY,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import {
  type PendingCreationExecutionSettings,
  worktreeSetupDiagnosticTranslationKey,
} from "./worktreeCreationModel";
import { requestWorktreeSetupConfirmation } from "./worktreeSetupConfirmStore";

/** Payload handed off when the initial Home turn fails after a managed worktree thread is created. */
export interface FailedWorktreeTurnHandoffParams {
  threadId: string;
  workspaceId?: string | null;
  submission: { turnId: string; prompt: string };
  richDraft: ComposerRichDraftPayload | null;
  hasAttachments: boolean;
  errorMessage: string;
}

/** Shared draft, execution, and handoff callbacks for managed worktree and main-workspace launches. */
export interface ContinueInMainWorkspaceParams {
  workspace: Workspace;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  execution: PendingCreationExecutionSettings;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  onThreadCreatedAndCleared?: (thread: Thread) => void;
  onFirstTurnSucceeded?: (thread: Thread, hasAttachments: boolean) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
  queryClient?: QueryClient;
}

/** Shared progress and setup-terminal callbacks for managed worktree creation flows. */
interface ManagedWorktreeCreationBaseParams
  extends ContinueInMainWorkspaceParams {
  operationId: string;
  onProgress: (record: WorktreeCreationRecord) => void;
  onPhaseChange: (phase: "running_setup" | "starting_session") => void;
  onSetupStarted?: (terminalId: string) => void;
  skipWaitSignal?: Promise<void>;
}

/** Parameters for launching a new thread inside a newly created managed worktree. */
export interface ExecuteNewWorktreeLaunchParams
  extends ManagedWorktreeCreationBaseParams {
  startRef: string | null;
  branchName: string | null;
}

/** Parameters for checking out a PR / MR into a new managed worktree and opening a linked chat. */
export interface ExecutePullRequestWorktreeLaunchParams
  extends ManagedWorktreeCreationBaseParams {
  prReference: string;
}

/** Discriminated result returned by new-worktree creation or main-workspace recovery launch. */
export type WorktreeThreadLaunchOutcome =
  | { status: "completed"; thread: Thread }
  | {
      status: "failed" | "cancelled";
      errorMessage: string;
      errorId: string | null;
      failureCode: CommandFailureCode | null;
    };

/** Discriminated result returned after attempting to rebuild a missing worktree from its local branch. */
export type RebuildWorktreeOutcome =
  | { ok: true; result: RebuildThreadWorktreeResult }
  | {
      ok: false;
      errorMessage: string;
      errorId: string | null;
      failureCode: CommandFailureCode | null;
    };

// Resolves `ProviderLaunchSpec` from the hydrated desktop settings store for `instanceId`.
function buildProviderSettingsForInstance(
  instanceId: string,
): ProviderLaunchSpec {
  const providerInstance =
    useSettingsStore.getState().settings.providerInstances[instanceId];
  if (providerInstance) {
    return buildInstanceProviderSettings(providerInstance);
  }
  return {
    provider: instanceId,
    instanceId,
    executablePath: getInstanceExecutablePath(providerInstance),
    serverUrl: null,
    providerConfig: null,
  };
}

// Invalidates workspace, thread, and quota caches after creating a new thread.
async function invalidateAfterThreadCreation(
  queryClient: QueryClient,
): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
  ]);
}

// Captures the navigation state when a worktree launch starts so completion only auto-selects
// if the user has not switched threads, views, or workspaces in the meantime.
function createHomeWaitGuard(): () => boolean {
  const initial = useNavigationStore.getState();
  const initialView = initial.activeView;
  const initialThreadId = initial.activeThreadId;
  const initialWorkspaceId = initial.activeWorkspaceId;
  return () => {
    const nav = useNavigationStore.getState();
    return (
      nav.activeView === initialView &&
      nav.activeThreadId === initialThreadId &&
      (initialWorkspaceId === null ||
        nav.activeWorkspaceId === null ||
        nav.activeWorkspaceId === initialWorkspaceId)
    );
  };
}

// Selects the newly created thread only if the user is still waiting on Home, otherwise notifies quietly.
function selectCreatedThreadUnlessNavigatedAway(
  thread: Thread,
  shouldAutoSelect: () => boolean,
): void {
  if (shouldAutoSelect()) {
    useNavigationStore.getState().selectThread(thread.id, thread.workspaceId);
    return;
  }
  const branch = thread.worktreeBranch?.trim();
  appToast.info(
    branch
      ? String(
          i18n.t("worktreeFlow.creationReadyInBackgroundBranchNotice", {
            branch,
          }),
        )
      : String(i18n.t("worktreeFlow.creationReadyInBackgroundNotice")),
  );
}

// Dispatches the optional first turn onto a newly created thread, handing off failures cleanly to ThreadView.
async function finishCreatedThreadHandoff(params: {
  thread: Thread;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  execution: PendingCreationExecutionSettings;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  shouldAutoSelect: () => boolean;
  onThreadCreatedAndCleared?: (thread: Thread) => void;
  onFirstTurnSucceeded?: (thread: Thread, hasAttachments: boolean) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
  queryClient: QueryClient;
}): Promise<void> {
  const { thread, hasDraft, execution, attachments, references } = params;
  await invalidateAfterThreadCreation(params.queryClient);
  useDraftStore.getState().setThreadSendError(thread.id, null);
  selectCreatedThreadUnlessNavigatedAway(thread, params.shouldAutoSelect);

  if (!hasDraft) {
    params.onThreadCreatedAndCleared?.(thread);
    return;
  }

  const turnId = crypto.randomUUID();
  params.onThreadCreatedAndCleared?.(thread);
  try {
    await sendTurn({
      threadId: thread.id,
      turnId,
      input: {
        prompt: params.promptText,
        attachments,
        references,
        skills: deduplicateSkillReferences(params.richDraft?.skills ?? []),
        permissionMode: execution.permissionMode,
        modelId: execution.modelId,
        reasoningEffort: execution.reasoningEffort,
      },
    });
    params.onFirstTurnSucceeded?.(thread, attachments.length > 0);
    void useSettingsStore
      .getState()
      .setProviderExecutionDefaults(execution.instanceId, {
        lastPermissionMode: clampGlobalSeedPermissionMode(
          execution.permissionMode,
        ),
        lastModelId: execution.modelId,
        lastReasoningEffort: execution.reasoningEffort,
      })
      .catch((error) => {
        appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      });
  } catch (error) {
    const errorMessage =
      extractErrorMessage(error) || String(i18n.t("errors.sendTurnFailed"));
    const handoffPayload: FailedWorktreeTurnHandoffParams = {
      threadId: thread.id,
      workspaceId: thread.workspaceId,
      submission: {
        turnId,
        prompt: params.promptText,
      },
      richDraft: params.richDraft,
      hasAttachments: attachments.length > 0,
      errorMessage,
    };
    if (params.onHandoffFailedSubmission) {
      params.onHandoffFailedSubmission(handoffPayload);
    } else {
      const drafts = useDraftStore.getState();
      drafts.setThreadDraft(thread.id, params.promptText, params.richDraft);
      drafts.setThreadSendError(thread.id, errorMessage);
    }
  }
}

// Invokes `createThread` with the given worktree strategy and maps failures into structured recovery outcomes.
async function createThreadWithStrategy(params: {
  workspace: Workspace;
  execution: PendingCreationExecutionSettings;
  worktreeStrategy: ThreadWorktreeStrategy;
}): Promise<
  | {
      ok: true;
      thread: Thread;
      worktreeBootstrap: WorktreeBootstrapSummary | null;
    }
  | {
      ok: false;
      status: "failed" | "cancelled";
      errorMessage: string;
      errorId: string | null;
      failureCode: CommandFailureCode | null;
    }
> {
  try {
    const result = await createThread({
      workspace: params.workspace.path,
      worktreeStrategy: params.worktreeStrategy,
      provider: buildProviderSettingsForInstance(params.execution.instanceId),
      instanceId: params.execution.instanceId,
      permissionMode: params.execution.permissionMode,
      modelId: params.execution.modelId,
      reasoningEffort: params.execution.reasoningEffort,
    });
    return {
      ok: true,
      thread: result.thread,
      worktreeBootstrap: result.worktreeBootstrap,
    };
  } catch (error) {
    const parts = formatCommandFailureParts(error);
    const fallback = String(i18n.t("errors.createThreadFailed"));
    const status =
      parts.code === "worktree_create_cancelled" ? "cancelled" : "failed";
    return {
      ok: false,
      status,
      errorMessage: parts.message || fallback,
      errorId: parts.errorId,
      failureCode: parts.code,
    };
  }
}

export interface WorktreeBootstrapOutcome {
  outcome:
    | "none"
    | "skipped"
    | "completed"
    | "skipped_wait"
    | "cancelled"
    | "failed";
  exitCode?: number | null;
}

export interface RunWorktreeBootstrapParams {
  workspaceId: string;
  workspaceName: string;
  worktreePath: string | null;
  bootstrap: WorktreeBootstrapSummary | null;
  queryClient?: QueryClient;
  shouldOpenTerminalDrawer?: () => boolean;
  onSetupStarted?: (terminalId: string) => void;
  skipWaitSignal?: Promise<void>;
}

// Emits `.worktreeinclude` copy/truncation and setup-config diagnostic toasts from `bootstrap`.
function notifyWorktreeBootstrapSummaries(
  bootstrap: WorktreeBootstrapSummary,
): void {
  const copiedCount = bootstrap.copiedIncludeFiles.length;
  if (bootstrap.truncatedByFileLimit || bootstrap.truncatedByByteLimit) {
    appToast.info(
      String(
        i18n.t("worktreeManage.confirm.copiedIncludeFilesTruncatedNotice", {
          count: copiedCount,
          skipped: bootstrap.skippedIncludeFilesCount,
        }),
      ),
    );
  } else if (copiedCount > 0) {
    appToast.info(
      String(
        i18n.t("worktreeManage.confirm.copiedIncludeFilesNotice", {
          count: copiedCount,
        }),
      ),
    );
  }
  if (bootstrap.setupDiagnostic) {
    appToast.info(
      String(
        i18n.t(
          worktreeSetupDiagnosticTranslationKey(bootstrap.setupDiagnostic.code),
        ),
      ),
    );
  }
}

// Awaits the Setup PTY result, optionally letting the user skip waiting while setup continues.
async function waitForSetupWithOptionalSkip(
  terminalId: string,
  skipWaitSignal?: Promise<void>,
): Promise<WorktreeBootstrapOutcome> {
  if (skipWaitSignal) {
    const settledPromise = waitWorktreeSetup(terminalId).then(
      (result) => ({ kind: "settled" as const, result }),
      (error: unknown) => ({ kind: "error" as const, error }),
    );
    const raced = await Promise.race([
      settledPromise,
      skipWaitSignal.then(() => ({ kind: "skipped_wait" as const })),
    ]);
    if (raced.kind === "skipped_wait") {
      appToast.info(String(i18n.t("worktreeFlow.setupSkippedWaitNotice")));
      return { outcome: "skipped_wait" };
    }
    if (raced.kind === "error") {
      throw raced.error;
    }
    return settleSetupWaitResult(raced.result);
  }
  return settleSetupWaitResult(await waitWorktreeSetup(terminalId));
}

// Maps backend `WorktreeSetupWaitResult` into a toast and typed bootstrap outcome.
function settleSetupWaitResult(result: {
  exitCode: number | null;
  exitSignal: string | null;
  cancelled: boolean;
}): WorktreeBootstrapOutcome {
  if (result.cancelled) {
    appToast.info(String(i18n.t("worktreeFlow.setupCancelledNotice")));
    return { outcome: "cancelled", exitCode: result.exitCode };
  }
  if (
    (result.exitCode !== null && result.exitCode !== 0) ||
    result.exitSignal !== null
  ) {
    appToast.error(
      String(
        i18n.t("worktreeFlow.setupFailedNotice", {
          code: result.exitCode ?? result.exitSignal ?? "",
        }),
      ),
    );
    return { outcome: "failed", exitCode: result.exitCode };
  }
  return { outcome: "completed", exitCode: result.exitCode };
}

// Surfaces bootstrap notices and executes `.pamu/worktree-setup.json` via the managed Setup PTY seam.
export async function runWorktreeBootstrap(
  params: RunWorktreeBootstrapParams,
): Promise<WorktreeBootstrapOutcome> {
  const { bootstrap, worktreePath, workspaceId, workspaceName } = params;
  if (!bootstrap) return { outcome: "none" };
  notifyWorktreeBootstrapSummaries(bootstrap);
  if (!bootstrap.setupHook || !worktreePath) return { outcome: "none" };

  const queryClient = params.queryClient ?? appQueryClient;
  if (!bootstrap.setupHook.autoRunEnabled) {
    const decision = await requestWorktreeSetupConfirmation({
      workspaceId,
      workspaceName,
      command: bootstrap.setupHook.command,
    });
    if (!decision.run) return { outcome: "skipped" };
    if (decision.rememberAutoRun) {
      try {
        await setWorkspaceAutoRunWorktreeSetup({
          workspaceId,
          autoRunWorktreeSetup: true,
        });
        void queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY });
      } catch (error) {
        appToast.error(
          extractErrorMessage(error) ||
            String(i18n.t("worktreeManage.confirm.setupHookAutoRunError")),
        );
        return { outcome: "failed" };
      }
    }
  }

  try {
    const started = await startWorktreeSetup({
      workspaceId,
      worktreePath,
      label: String(i18n.t("worktreeManage.confirm.setupHookTerminalTitle")),
    });
    useWorkbenchSyncStore.getState().requestAdoptTerminalSession({
      root: {
        workspaceId,
        worktreePath,
        rootKey: buildExecutionRootKey(workspaceId, worktreePath),
        workspaceName,
      },
      session: started.terminal,
      openDrawer: params.shouldOpenTerminalDrawer
        ? params.shouldOpenTerminalDrawer()
        : true,
    });
    params.onSetupStarted?.(started.terminal.terminalId);
    return await waitForSetupWithOptionalSkip(
      started.terminal.terminalId,
      params.skipWaitSignal,
    );
  } catch (error) {
    appToast.error(
      extractErrorMessage(error) ||
        String(i18n.t("worktreeFlow.setupStartFailedNotice")),
    );
    return { outcome: "failed" };
  }
}

// Requests stopping an active Setup PTY session launched during worktree bootstrap.
export async function requestStopWorktreeSetup(
  terminalId: string,
): Promise<boolean> {
  try {
    await stopTerminal(terminalId);
    return true;
  } catch {
    return false;
  }
}

// Runs Setup bootstrap and dispatches the optional first turn for a freshly created managed-worktree thread.
async function finalizeCreatedWorktreeThread(
  params: Omit<
    ManagedWorktreeCreationBaseParams,
    "operationId" | "onProgress" | "queryClient"
  > & {
    thread: Thread;
    worktreeBootstrap: WorktreeBootstrapSummary | null;
    shouldAutoSelect: () => boolean;
    queryClient: QueryClient;
  },
): Promise<WorktreeThreadLaunchOutcome> {
  const bootstrapOutcome = await runWorktreeBootstrap({
    workspaceId: params.workspace.id,
    workspaceName: params.workspace.name,
    worktreePath: params.thread.worktreePath,
    bootstrap: params.worktreeBootstrap,
    queryClient: params.queryClient,
    shouldOpenTerminalDrawer: params.shouldAutoSelect,
    onSetupStarted: (terminalId) => {
      params.onPhaseChange("running_setup");
      params.onSetupStarted?.(terminalId);
    },
    skipWaitSignal: params.skipWaitSignal,
  });

  if (
    bootstrapOutcome.outcome === "failed" ||
    bootstrapOutcome.outcome === "cancelled"
  ) {
    await invalidateAfterThreadCreation(params.queryClient);
    if (params.hasDraft || params.attachments.length > 0) {
      if (params.onHandoffFailedSubmission) {
        params.onHandoffFailedSubmission({
          threadId: params.thread.id,
          workspaceId: params.thread.workspaceId,
          submission: { turnId: "", prompt: params.promptText },
          richDraft: params.richDraft,
          hasAttachments: params.attachments.length > 0,
          errorMessage: "",
        });
      } else {
        useDraftStore
          .getState()
          .setThreadDraft(
            params.thread.id,
            params.promptText,
            params.richDraft,
          );
      }
    }
    selectCreatedThreadUnlessNavigatedAway(
      params.thread,
      params.shouldAutoSelect,
    );
    params.onThreadCreatedAndCleared?.(params.thread);
    return { status: "completed", thread: params.thread };
  }

  params.onPhaseChange("starting_session");
  await finishCreatedThreadHandoff({
    thread: params.thread,
    promptText: params.promptText,
    richDraft: params.richDraft,
    hasDraft: params.hasDraft,
    execution: params.execution,
    attachments: params.attachments,
    references: params.references,
    shouldAutoSelect: params.shouldAutoSelect,
    onThreadCreatedAndCleared: params.onThreadCreatedAndCleared,
    onFirstTurnSucceeded: params.onFirstTurnSucceeded,
    onHandoffFailedSubmission: params.onHandoffFailedSubmission,
    queryClient: params.queryClient,
  });
  return { status: "completed", thread: params.thread };
}

// Subscribes to live worktree creation progress events for `operationId` (non-fatal when unavailable).
async function subscribeWorktreeProgress(
  operationId: string,
  onProgress: (record: WorktreeCreationRecord) => void,
): Promise<(() => void) | null> {
  try {
    return await onWorktreeCreationProgress((event) => {
      if (event.record.operationId === operationId) {
        onProgress(event.record);
      }
    });
  } catch {
    return null;
  }
}

// Creates a new thread inside a newly created managed worktree while streaming live progress events.
export async function executeNewWorktreeThreadLaunch(
  params: ExecuteNewWorktreeLaunchParams,
): Promise<WorktreeThreadLaunchOutcome> {
  const queryClient = params.queryClient ?? appQueryClient;
  const shouldAutoSelect = createHomeWaitGuard();
  const unlisten = await subscribeWorktreeProgress(
    params.operationId,
    params.onProgress,
  );
  try {
    const created = await createThreadWithStrategy({
      workspace: params.workspace,
      execution: params.execution,
      worktreeStrategy: {
        mode: "new_worktree",
        operationId: params.operationId,
        startRef: params.startRef,
        branchName: params.branchName,
      },
    });
    if (!created.ok) {
      return {
        status: created.status,
        errorMessage: created.errorMessage,
        errorId: created.errorId,
        failureCode: created.failureCode,
      };
    }
    return await finalizeCreatedWorktreeThread({
      ...params,
      thread: created.thread,
      worktreeBootstrap: created.worktreeBootstrap,
      shouldAutoSelect,
      queryClient,
    });
  } finally {
    unlisten?.();
  }
}

// Checks out a PR / MR into a new managed worktree, auto-links its thread, and runs bootstrap + handoff.
export async function executePullRequestWorktreeLaunch(
  params: ExecutePullRequestWorktreeLaunchParams,
): Promise<WorktreeThreadLaunchOutcome> {
  const queryClient = params.queryClient ?? appQueryClient;
  const shouldAutoSelect = createHomeWaitGuard();
  const unlisten = await subscribeWorktreeProgress(
    params.operationId,
    params.onProgress,
  );
  try {
    const result = await checkoutPullRequestWorktree({
      workspaceId: params.workspace.id,
      reference: params.prReference,
      operationId: params.operationId,
      thread: {
        provider: buildProviderSettingsForInstance(params.execution.instanceId),
        instanceId: params.execution.instanceId,
        permissionMode: params.execution.permissionMode,
        modelId: params.execution.modelId,
        reasoningEffort: params.execution.reasoningEffort,
      },
    });
    if (!result.thread) {
      return {
        status: "failed",
        errorMessage: String(i18n.t("errors.createThreadFailed")),
        errorId: null,
        failureCode: null,
      };
    }
    if (result.branchRenamedOnCollision) {
      appToast.info(
        String(
          i18n.t("worktreeFlow.prBranchRenamedNotice", {
            branch: result.worktree.branch ?? result.pullRequest.headBranch,
          }),
        ),
      );
    }
    void pullRequestStore
      .getState()
      .loadThreadPullRequests(result.thread.id, { silent: true });
    return await finalizeCreatedWorktreeThread({
      ...params,
      thread: result.thread,
      worktreeBootstrap: result.bootstrap,
      shouldAutoSelect,
      queryClient,
    });
  } catch (error) {
    const parts = formatCommandFailureParts(error);
    const fallback = String(i18n.t("errors.createThreadFailed"));
    const status =
      parts.code === "worktree_create_cancelled" ? "cancelled" : "failed";
    return {
      status,
      errorMessage: parts.message || fallback,
      errorId: parts.errorId,
      failureCode: parts.code,
    };
  } finally {
    unlisten?.();
  }
}

// Recovers a failed worktree creation by creating the thread in the workspace main directory instead.
export async function continuePendingCreationInMainWorkspace(
  params: ContinueInMainWorkspaceParams,
): Promise<WorktreeThreadLaunchOutcome> {
  const queryClient = params.queryClient ?? appQueryClient;
  const shouldAutoSelect = createHomeWaitGuard();
  const created = await createThreadWithStrategy({
    workspace: params.workspace,
    execution: params.execution,
    worktreeStrategy: { mode: "workspace_root" },
  });
  if (!created.ok) {
    return {
      status: created.status,
      errorMessage: created.errorMessage,
      errorId: created.errorId,
      failureCode: created.failureCode,
    };
  }
  await finishCreatedThreadHandoff({
    thread: created.thread,
    promptText: params.promptText,
    richDraft: params.richDraft,
    hasDraft: params.hasDraft,
    execution: params.execution,
    attachments: params.attachments,
    references: params.references,
    shouldAutoSelect,
    onThreadCreatedAndCleared: params.onThreadCreatedAndCleared,
    onFirstTurnSucceeded: params.onFirstTurnSucceeded,
    onHandoffFailedSubmission: params.onHandoffFailedSubmission,
    queryClient,
  });
  return { status: "completed", thread: created.thread };
}

// Requests cancellation of an in-flight managed worktree creation operation.
export async function requestCancelWorktreeCreation(
  operationId: string,
): Promise<boolean> {
  try {
    return await cancelWorktreeCreation(operationId);
  } catch {
    return false;
  }
}

// Rebuilds a missing managed worktree from its preserved local branch and refreshes thread & workspace caches.
export async function rebuildMissingThreadWorktree(
  threadId: string,
  deps?: { queryClient?: QueryClient },
): Promise<RebuildWorktreeOutcome> {
  const queryClient = deps?.queryClient ?? appQueryClient;
  try {
    const result = await rebuildThreadWorktree(threadId);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: THREADS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: ARCHIVED_THREADS_QUERY_KEY }),
      queryClient.invalidateQueries({ queryKey: WORKSPACES_QUERY_KEY }),
    ]);
    await threadProjectionStore.getState().syncActiveThreadSnapshot();
    if (result.thread.workspaceId) {
      const workspaces =
        queryClient.getQueryData<Workspace[]>(WORKSPACES_QUERY_KEY);
      const workspaceName =
        workspaces?.find((ws) => ws.id === result.thread.workspaceId)?.name ??
        result.worktree.repoName;
      void runWorktreeBootstrap({
        workspaceId: result.thread.workspaceId,
        workspaceName,
        worktreePath: result.worktree.path,
        bootstrap: result.bootstrap,
        queryClient,
      });
    }
    return { ok: true, result };
  } catch (error) {
    const parts = formatCommandFailureParts(error);
    const errorMessage =
      extractErrorMessage(error) || String(i18n.t("errors.createThreadFailed"));
    return {
      ok: false,
      errorMessage,
      errorId: parts.errorId,
      failureCode: parts.code,
    };
  }
}
