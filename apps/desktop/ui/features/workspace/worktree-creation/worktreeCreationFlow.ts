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
  WorktreeCreationRecord,
} from "@pamu/contracts";
import type { QueryClient } from "@tanstack/react-query";
import {
  cancelWorktreeCreation,
  createThread,
  listWorktreeCreations,
  onWorktreeCreationProgress,
  rebuildThreadWorktree,
  sendTurn,
} from "@/agent/client";
import { grantWorkspaceExtensionTrust } from "@/agent/extensions";
import { threadProjectionStore } from "@/agent/projection";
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
  THREADS_QUERY_KEY,
  useDraftStore,
  useNavigationStore,
  useSettingsStore,
  useWorkbenchSyncStore,
  WORKSPACES_QUERY_KEY,
} from "@/state";
import type { PendingCreationExecutionSettings } from "./worktreeCreationModel";

/** Payload handed off when the initial Home turn fails after a managed worktree thread is created. */
export interface FailedWorktreeTurnHandoffParams {
  threadId: string;
  workspaceId?: string | null;
  submission: { turnId: string; prompt: string };
  richDraft: ComposerRichDraftPayload | null;
  hasAttachments: boolean;
  errorMessage: string;
}

/** Parameters for launching a new thread inside a newly created managed worktree. */
export interface ExecuteNewWorktreeLaunchParams {
  operationId: string;
  workspace: Workspace;
  startRef: string | null;
  branchName: string | null;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  execution: PendingCreationExecutionSettings;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  onProgress: (record: WorktreeCreationRecord) => void;
  onPhaseChange: (phase: "starting_session") => void;
  onThreadCreatedAndCleared?: (thread: Thread) => void;
  onFirstTurnSucceeded?: (thread: Thread, hasAttachments: boolean) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
  queryClient?: QueryClient;
}

/** Parameters for recovering a failed worktree launch by creating the thread in the workspace main root. */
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

// Dispatches the optional first turn onto a newly created thread, handing off failures cleanly to ThreadView.
async function finishCreatedThreadHandoff(params: {
  thread: Thread;
  promptText: string;
  richDraft: ComposerRichDraftPayload | null;
  hasDraft: boolean;
  execution: PendingCreationExecutionSettings;
  attachments: TurnAttachmentMeta[];
  references: WorkspaceReference[];
  onThreadCreatedAndCleared?: (thread: Thread) => void;
  onFirstTurnSucceeded?: (thread: Thread, hasAttachments: boolean) => void;
  onHandoffFailedSubmission?: (params: FailedWorktreeTurnHandoffParams) => void;
  queryClient: QueryClient;
}): Promise<void> {
  const { thread, hasDraft, execution, attachments, references } = params;
  await invalidateAfterThreadCreation(params.queryClient);
  useDraftStore.getState().setThreadSendError(thread.id, null);
  useNavigationStore.getState().selectThread(thread.id, thread.workspaceId);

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
        ...(execution.permissionMode !== "full_access"
          ? { lastPermissionMode: execution.permissionMode }
          : {}),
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
  | { ok: true; thread: Thread }
  | {
      ok: false;
      status: "failed" | "cancelled";
      errorMessage: string;
      errorId: string | null;
      failureCode: CommandFailureCode | null;
    }
> {
  try {
    const thread = await createThread({
      workspace: params.workspace.path,
      worktreeStrategy: params.worktreeStrategy,
      provider: buildProviderSettingsForInstance(params.execution.instanceId),
      instanceId: params.execution.instanceId,
      permissionMode: params.execution.permissionMode,
      modelId: params.execution.modelId,
      reasoningEffort: params.execution.reasoningEffort,
    });
    return { ok: true, thread };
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

// Emits post-creation toasts for copied `.worktreeinclude` files and opt-in terminal execution of `.pamu/worktree-setup.json`.
export function notifyWorktreeBootstrap(
  workspace: Workspace,
  worktreePath: string | null,
  record: WorktreeCreationRecord | null,
): void {
  if (!record) return;
  if (record.copiedIncludeFiles.length > 0) {
    appToast.info(
      String(
        i18n.t("worktreeManage.confirm.copiedIncludeFilesNotice", {
          count: record.copiedIncludeFiles.length,
        }),
      ),
    );
  }
  if (record.setupHook && worktreePath) {
    const setupHook = record.setupHook;
    const isTrusted = setupHook.trustStatus === "trusted";
    const isStale = setupHook.trustStatus === "stale_digest";
    const noticeKey = isTrusted
      ? "worktreeManage.confirm.setupHookReadyNotice"
      : isStale
        ? "worktreeManage.confirm.setupHookStaleNotice"
        : "worktreeManage.confirm.setupHookUntrustedNotice";
    const actionKey = isTrusted
      ? "worktreeManage.confirm.setupHookRunAction"
      : "worktreeManage.confirm.setupHookTrustAndRunAction";

    const runHookInTerminal = () => {
      useWorkbenchSyncStore.getState().requestRunInTerminal({
        root: {
          workspaceId: workspace.id,
          worktreePath,
          rootKey: buildExecutionRootKey(workspace.id, worktreePath),
          workspaceName: workspace.name,
        },
        title: String(i18n.t("worktreeManage.confirm.setupHookTerminalTitle")),
        command: setupHook.command,
      });
    };

    appToast.info(
      String(
        i18n.t(noticeKey, {
          command: setupHook.command,
        }),
      ),
      {
        timeout: 20_000,
        action: {
          label: String(i18n.t(actionKey)),
          onClick: () => {
            if (isTrusted) {
              runHookInTerminal();
              return;
            }
            void grantWorkspaceExtensionTrust({
              workspaceId: workspace.id,
              items: [
                {
                  extensionKind: "project_hook",
                  extensionKey: setupHook.extensionKey,
                  declarationDigest: setupHook.declarationDigest,
                },
              ],
            })
              .then(() => {
                runHookInTerminal();
              })
              .catch((error) => {
                appToast.error(
                  extractErrorMessage(error) ||
                    String(
                      i18n.t("worktreeManage.confirm.setupHookTrustError"),
                    ),
                );
              });
          },
        },
      },
    );
  }
}

// Creates a new thread inside a newly created managed worktree while streaming live progress events.
export async function executeNewWorktreeThreadLaunch(
  params: ExecuteNewWorktreeLaunchParams,
): Promise<WorktreeThreadLaunchOutcome> {
  const queryClient = params.queryClient ?? appQueryClient;
  let unlisten: (() => void) | null = null;
  let completedRecord: WorktreeCreationRecord | null = null;
  try {
    unlisten = await onWorktreeCreationProgress((event) => {
      if (event.record.operationId === params.operationId) {
        if (event.record.phase === "completed") {
          completedRecord = event.record;
        }
        params.onProgress(event.record);
      }
    });
  } catch {
    // Non-fatal: proceed even if progress stream subscription fails in constrained environments.
  }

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

    let finalRecord: WorktreeCreationRecord | null = completedRecord;
    if (!finalRecord) {
      const records = await listWorktreeCreations(params.workspace.id).catch(
        () => [] as WorktreeCreationRecord[],
      );
      finalRecord =
        records.find((entry) => entry.operationId === params.operationId) ??
        null;
    }

    notifyWorktreeBootstrap(
      params.workspace,
      created.thread.worktreePath,
      finalRecord,
    );

    params.onPhaseChange("starting_session");
    await finishCreatedThreadHandoff({
      thread: created.thread,
      promptText: params.promptText,
      richDraft: params.richDraft,
      hasDraft: params.hasDraft,
      execution: params.execution,
      attachments: params.attachments,
      references: params.references,
      onThreadCreatedAndCleared: params.onThreadCreatedAndCleared,
      onFirstTurnSucceeded: params.onFirstTurnSucceeded,
      onHandoffFailedSubmission: params.onHandoffFailedSubmission,
      queryClient,
    });
    return { status: "completed", thread: created.thread };
  } finally {
    unlisten?.();
  }
}

// Recovers a failed worktree creation by creating the thread in the workspace main directory instead.
export async function continuePendingCreationInMainWorkspace(
  params: ContinueInMainWorkspaceParams,
): Promise<WorktreeThreadLaunchOutcome> {
  const queryClient = params.queryClient ?? appQueryClient;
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
