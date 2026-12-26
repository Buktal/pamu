/**
 * Orchestrates HomeView composer state, workspace-scoped execution presets, provider switcher
 * options, attachment staging, Worktree selection, and first-turn submission wiring.
 */

import type { Workspace } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import type { useProviderInstances } from "@/features/providers/status";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachments,
} from "@/features/threads/composer";
import {
  handoffFailedHomeSubmission,
  TurnSubmitGuard,
} from "@/features/threads/submission";
import {
  useActiveWorkspace,
  useWorkspaceCommandBusy,
  useWorkspacesQuery,
} from "@/features/workspace/useWorkspaces";
import { useHomeWorktreeState } from "@/features/workspace/worktree-creation";
import {
  parsePromptSelectionQuotes,
  type SelectionQuoteItem,
} from "@/lib/selection-quotes";
import {
  HOME_COMPOSER_SCOPE,
  useNavigationStore,
  useSelectionQuoteStore,
} from "@/state";
import { greetingKeyForHour, useAdaptiveGreeting } from "./useAdaptiveGreeting";
import { useHomeExecutionPresets } from "./useHomeExecutionPresets";
import { useHomeSubmission } from "./useHomeSubmission";

const EMPTY_QUOTES: readonly SelectionQuoteItem[] = [];

type HomeTranslator = TFunction;
type ActiveProviderEntry = ReturnType<
  typeof useProviderInstances
>["activeInstance"];

// Determines whether the active provider instance still requires setup or authentication.
function isProviderSetupRequired(entry: ActiveProviderEntry): boolean {
  return (
    !entry.instance.enabled ||
    entry.readiness.kind === "cli-missing" ||
    entry.readiness.kind === "path-invalid" ||
    entry.readiness.kind === "cli-unavailable" ||
    entry.readiness.kind === "unauthenticated"
  );
}

// Resolves the inline Home composer notice message for missing workspace or provider readiness states.
function resolveHomeNoticeText(params: {
  workspaceMissing: boolean;
  needsSetup: boolean;
  readinessKind: ActiveProviderEntry["readiness"]["kind"];
  activeShortName: string;
  t: HomeTranslator;
}): string {
  const { workspaceMissing, needsSetup, readinessKind, activeShortName, t } =
    params;
  if (workspaceMissing) return t("home.workspaceMissingNotice");
  if (needsSetup) {
    return t("home.providerSetupRequiredNotice", { name: activeShortName });
  }
  if (readinessKind === "checking") {
    return t("home.providerCheckingNotice", { name: activeShortName });
  }
  if (readinessKind === "auth-unknown") {
    return t("home.providerAuthUnknownNotice", { name: activeShortName });
  }
  return t("home.workspaceNotSelectedNotice", { name: activeShortName });
}

// Owns local Home composer draft, error/notice banners, refs, and Worktree draft handoff callbacks.
function useHomeDraftState() {
  const [draft, setDraft] = useState("");
  const [richDraft, setRichDraft] = useState<ComposerRichDraftPayload | null>(
    null,
  );
  const [composerRestoreNonce, setComposerRestoreNonce] = useState(0);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const clearAttachmentsRef = useRef<() => void>(() => {});

  // Clears Home text and rich draft immediately on handoff while retaining attachments until sendTurn succeeds.
  const handleClearSubmittedWorktreeDraft = useCallback(() => {
    setDraft("");
    setRichDraft(null);
    setComposerError(null);
    composerEditorRef.current?.clear();
    setNoticeVisible(false);
  }, []);

  // Releases submitted Home attachments only after the first turn actually dispatches cleanly.
  const handleClearSubmittedWorktreeAttachments = useCallback(() => {
    clearAttachmentsRef.current();
  }, []);

  // Releases submitted Home quotes after a Worktree first turn succeeds (even without attachments).
  const handleClearSubmittedWorktreeQuotes = useCallback(() => {
    useSelectionQuoteStore.getState().clearQuotes(HOME_COMPOSER_SCOPE);
  }, []);

  // Restores a discarded Worktree launch's visible prompt and rich tokens back into HomeView's composer.
  const handleRestoreWorktreeDraft = useCallback(
    (promptText: string, nextRichDraft: ComposerRichDraftPayload | null) => {
      const { visiblePrompt } = parsePromptSelectionQuotes(promptText);
      setDraft(visiblePrompt);
      setRichDraft(nextRichDraft);
      setComposerError(null);
      setComposerRestoreNonce((nonce) => nonce + 1);
    },
    [],
  );

  return {
    draft,
    setDraft,
    richDraft,
    setRichDraft,
    composerRestoreNonce,
    composerError,
    setComposerError,
    noticeVisible,
    setNoticeVisible,
    isSubmitting,
    setIsSubmitting,
    submitGuardRef,
    composerEditorRef,
    clearAttachmentsRef,
    handleClearSubmittedWorktreeDraft,
    handleClearSubmittedWorktreeAttachments,
    handleClearSubmittedWorktreeQuotes,
    handleRestoreWorktreeDraft,
  };
}

// Derives adaptive greeting text, workspace availability flags, and setup notice messaging for HomeView.
function useHomeGreetingAndNotice(params: {
  activeWorkspace: Workspace | null;
  resolvedActiveInstance: ActiveProviderEntry;
  activeShortName: string;
  t: HomeTranslator;
}) {
  const { activeWorkspace, resolvedActiveInstance, activeShortName, t } =
    params;
  const fallbackGreetingKey = greetingKeyForHour(new Date().getHours());
  const adaptiveGreeting = useAdaptiveGreeting(t(fallbackGreetingKey));
  const greetingText = t(adaptiveGreeting.greetingKey);
  const workspaceMissing =
    activeWorkspace !== null && !activeWorkspace.available;
  const needsSetup = isProviderSetupRequired(resolvedActiveInstance);
  const noticeText = resolveHomeNoticeText({
    workspaceMissing,
    needsSetup,
    readinessKind: resolvedActiveInstance.readiness.kind,
    activeShortName,
    t,
  });

  return {
    adaptiveGreeting,
    greetingText,
    workspaceMissing,
    needsSetup,
    noticeText,
  };
}

// Aggregates HomeView workspace, greeting, draft, attachments, Worktree, and submission state.
export function useHomeComposerState() {
  const { t } = useTranslation();
  const setActiveView = useNavigationStore((state) => state.setActiveView);
  const selectWorkspace = useNavigationStore((state) => state.selectWorkspace);
  const openProviderSettings = useNavigationStore(
    (state) => state.openProviderSettings,
  );
  const { workspaces } = useWorkspacesQuery();
  const activeWorkspace = useActiveWorkspace(workspaces);
  const isBusy = useWorkspaceCommandBusy();
  const hostActionsAvailable = isDesktopHost();

  const draftState = useHomeDraftState();
  const worktreeState = useHomeWorktreeState({
    activeWorkspaceId: activeWorkspace?.id ?? null,
    onClearSubmittedHomeDraft: draftState.handleClearSubmittedWorktreeDraft,
    onClearSubmittedHomeAttachments:
      draftState.handleClearSubmittedWorktreeAttachments,
    onClearSubmittedHomeQuotes: draftState.handleClearSubmittedWorktreeQuotes,
    onRestoreHomeDraft: draftState.handleRestoreWorktreeDraft,
    onHandoffFailedSubmission: handoffFailedHomeSubmission,
  });

  const selectedExistingWorktreePath =
    worktreeState.worktreeSelection.enabled &&
    worktreeState.worktreeSelection.mode === "existing"
      ? worktreeState.worktreeSelection.worktreePath
      : null;
  const busy = isBusy || draftState.isSubmitting;
  const presets = useHomeExecutionPresets({
    activeWorkspace,
    hostActionsAvailable,
    busy,
    t,
  });

  const attachments = useComposerAttachments({
    scopeKey: HOME_ATTACHMENT_SCOPE,
    providerId: presets.resolvedActiveInstance.instance.providerKind,
    capabilities: presets.resolvedActiveInstance.capabilities,
    workspacePath:
      selectedExistingWorktreePath ?? activeWorkspace?.path ?? null,
    workspaceId: activeWorkspace?.id ?? null,
    worktreePath: selectedExistingWorktreePath,
    editorRef: draftState.composerEditorRef,
    disabled: draftState.isSubmitting,
  });
  draftState.clearAttachmentsRef.current =
    attachments.clearSubmittedAttachments;

  const quotes = useSelectionQuoteStore(
    (state) => state.quotesByScope[HOME_COMPOSER_SCOPE] ?? EMPTY_QUOTES,
  );
  const hasDraft =
    draftState.draft.trim().length > 0 ||
    (draftState.richDraft?.references.length ?? 0) > 0 ||
    attachments.readyMetas.length > 0 ||
    quotes.length > 0;
  const status = useHomeGreetingAndNotice({
    activeWorkspace,
    resolvedActiveInstance: presets.resolvedActiveInstance,
    activeShortName: presets.activeShortName,
    t,
  });

  const handleCreateOrPrompt = useHomeSubmission({
    busy,
    canSubmitAttachments: attachments.guard.canSubmit,
    activeWorkspace,
    hostActionsAvailable,
    needsSetup: status.needsSetup,
    hasDraft,
    draft: draftState.draft,
    richDraft: draftState.richDraft,
    instanceId: presets.activeInstanceId,
    permissionMode: presets.selectedPermissionMode,
    modelId: presets.selectedModelId,
    reasoningEffort: presets.selectedReasoningEffort,
    worktreeSelection: worktreeState.worktreeSelection,
    submitGuardRef: draftState.submitGuardRef,
    composerEditorRef: draftState.composerEditorRef,
    clearSubmittedAttachments: attachments.clearSubmittedAttachments,
    onStartNewWorktreeCreation: worktreeState.startNewWorktreeCreation,
    setDraft: draftState.setDraft,
    setRichDraft: draftState.setRichDraft,
    setComposerError: draftState.setComposerError,
    setNoticeVisible: draftState.setNoticeVisible,
    setIsSubmitting: draftState.setIsSubmitting,
  });

  return {
    setActiveView,
    selectWorkspace,
    openProviderSettings,
    workspaces,
    activeWorkspace,
    hostActionsAvailable,
    ...draftState,
    worktreeState,
    selectedExistingWorktreePath,
    attachments,
    quotes,
    hasDraft,
    busy,
    ...status,
    handleCreateOrPrompt,
    ...presets,
  };
}
