/**
 * Orchestrates HomeView composer state, workspace-scoped execution presets, provider switcher
 * options, attachment staging, Worktree selection, and first-turn submission wiring.
 */

import type { Workspace } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { isDesktopHost } from "@/agent/shell";
import type { useProviderInstances } from "@/features/providers/status";
import {
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
  homeAttachmentScope,
  useComposerAttachmentStore,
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
import { MAX_CACHED_THREADS, upsertLruRecord } from "@/lib/utils";
import {
  homeQuoteScope,
  useNavigationStore,
  useSelectionQuoteStore,
  useWorkbenchSyncStore,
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

interface HomeDraftEntry {
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  composerError: string | null;
}

const EMPTY_HOME_DRAFT_ENTRY: HomeDraftEntry = {
  draft: "",
  richDraft: null,
  composerError: null,
};

// Applies a bounded LRU update for one workspace's Home draft entry, pruning cleared entries.
function patchHomeDraftEntry(
  prev: { entries: Record<string, HomeDraftEntry>; order: string[] },
  scopeKey: string,
  updater: (current: HomeDraftEntry) => HomeDraftEntry,
): { entries: Record<string, HomeDraftEntry>; order: string[] } {
  const current = prev.entries[scopeKey] ?? EMPTY_HOME_DRAFT_ENTRY;
  const next = updater(current);
  if (
    next.draft === "" &&
    next.richDraft === null &&
    next.composerError === null
  ) {
    if (!(scopeKey in prev.entries)) return prev;
    const entries = { ...prev.entries };
    delete entries[scopeKey];
    return {
      entries,
      order: prev.order.filter((key) => key !== scopeKey),
    };
  }
  const updated = upsertLruRecord(
    prev.entries,
    prev.order,
    scopeKey,
    next,
    scopeKey,
    MAX_CACHED_THREADS,
  );
  return { entries: updated.record, order: updated.order };
}

interface HomeDraftMapState {
  entries: Record<string, HomeDraftEntry>;
  order: string[];
}

// Builds workspace-targeted draft clear/restore callbacks shared by Home Worktree launches.
function useHomeWorktreeDraftCallbacks(params: {
  activeScopeRef: React.RefObject<string>;
  composerEditorRef: React.RefObject<ComposerEditorHandle | null>;
  clearAttachmentsRef: React.RefObject<() => void>;
  setDraftMap: React.Dispatch<React.SetStateAction<HomeDraftMapState>>;
  setNoticeVisible: React.Dispatch<React.SetStateAction<boolean>>;
  setComposerRestoreNonce: React.Dispatch<React.SetStateAction<number>>;
}) {
  const {
    activeScopeRef,
    composerEditorRef,
    clearAttachmentsRef,
    setDraftMap,
    setNoticeVisible,
    setComposerRestoreNonce,
  } = params;

  // Clears the target workspace's Home text and rich draft immediately on handoff.
  const handleClearSubmittedWorktreeDraft = useCallback(
    (workspaceId?: string | null) => {
      const targetScope =
        workspaceId !== undefined
          ? homeQuoteScope(workspaceId)
          : activeScopeRef.current;
      setDraftMap((prev) =>
        patchHomeDraftEntry(prev, targetScope, () => EMPTY_HOME_DRAFT_ENTRY),
      );
      if (targetScope === activeScopeRef.current) {
        composerEditorRef.current?.clear();
        setNoticeVisible(false);
      }
    },
    [activeScopeRef, composerEditorRef, setDraftMap, setNoticeVisible],
  );

  // Releases submitted Home attachments only after the first turn actually dispatches cleanly.
  const handleClearSubmittedWorktreeAttachments = useCallback(
    (workspaceId?: string | null) => {
      if (workspaceId !== undefined) {
        useComposerAttachmentStore
          .getState()
          .clearScope(homeAttachmentScope(workspaceId), {
            cancelRemote: false,
          });
        return;
      }
      clearAttachmentsRef.current();
    },
    [clearAttachmentsRef],
  );

  // Releases submitted Home quotes after a Worktree first turn succeeds (even without attachments).
  const handleClearSubmittedWorktreeQuotes = useCallback(
    (workspaceId?: string | null) => {
      const targetScope =
        workspaceId !== undefined
          ? homeQuoteScope(workspaceId)
          : activeScopeRef.current;
      useSelectionQuoteStore.getState().clearQuotes(targetScope);
    },
    [activeScopeRef],
  );

  // Restores a discarded Worktree launch's visible prompt and rich tokens back into its workspace draft.
  const handleRestoreWorktreeDraft = useCallback(
    (
      promptText: string,
      nextRichDraft: ComposerRichDraftPayload | null,
      workspaceId?: string | null,
    ) => {
      const targetScope =
        workspaceId !== undefined
          ? homeQuoteScope(workspaceId)
          : activeScopeRef.current;
      const { visiblePrompt } = parsePromptSelectionQuotes(promptText);
      setDraftMap((prev) =>
        patchHomeDraftEntry(prev, targetScope, () => ({
          draft: visiblePrompt,
          richDraft: nextRichDraft,
          composerError: null,
        })),
      );
      setComposerRestoreNonce((nonce) => nonce + 1);
    },
    [activeScopeRef, setComposerRestoreNonce, setDraftMap],
  );

  return {
    handleClearSubmittedWorktreeDraft,
    handleClearSubmittedWorktreeAttachments,
    handleClearSubmittedWorktreeQuotes,
    handleRestoreWorktreeDraft,
  };
}

// Returns the workspace-scoped Home draft-map LRU key (aligned with the Home quote scope).
function homeDraftScope(workspaceId?: string | null): string {
  return homeQuoteScope(workspaceId);
}

// Owns workspace-scoped Home composer drafts, error/notice banners, refs, and Worktree draft handoff callbacks.
function useHomeDraftState(activeWorkspaceId: string | null) {
  const activeDraftScope = homeDraftScope(activeWorkspaceId);
  const activeScopeRef = useRef(activeDraftScope);
  activeScopeRef.current = activeDraftScope;
  const [draftMap, setDraftMap] = useState<HomeDraftMapState>({
    entries: {},
    order: [],
  });
  const [composerRestoreNonce, setComposerRestoreNonce] = useState(0);
  const [noticeVisible, setNoticeVisible] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const pendingHomeDraftPrefill = useWorkbenchSyncStore(
    (state) => state.pendingHomeDraftPrefill,
  );
  const submitGuardRef = useRef<TurnSubmitGuard>(new TurnSubmitGuard());
  const composerEditorRef = useRef<ComposerEditorHandle | null>(null);
  const clearAttachmentsRef = useRef<() => void>(() => {});
  const currentEntry =
    draftMap.entries[activeDraftScope] ?? EMPTY_HOME_DRAFT_ENTRY;

  // Applies one confirmed deep-link draft prefill strictly into composer state without auto-submitting.
  useEffect(() => {
    if (!pendingHomeDraftPrefill) return;
    useWorkbenchSyncStore
      .getState()
      .consumePendingHomeDraftPrefill(pendingHomeDraftPrefill.seq);
    const targetScope = homeDraftScope(pendingHomeDraftPrefill.workspaceId);
    setDraftMap((prev) =>
      patchHomeDraftEntry(prev, targetScope, () => ({
        draft: pendingHomeDraftPrefill.prompt,
        richDraft: null,
        composerError: null,
      })),
    );
    setComposerRestoreNonce((nonce) => nonce + 1);
    setNoticeVisible(false);
  }, [pendingHomeDraftPrefill]);

  const setDraft = useCallback((draft: string) => {
    setDraftMap((prev) =>
      patchHomeDraftEntry(prev, activeScopeRef.current, (cur) => ({
        ...cur,
        draft,
      })),
    );
  }, []);
  const setRichDraft = useCallback(
    (richDraft: ComposerRichDraftPayload | null) => {
      setDraftMap((prev) =>
        patchHomeDraftEntry(prev, activeScopeRef.current, (cur) => ({
          ...cur,
          richDraft,
        })),
      );
    },
    [],
  );
  const setComposerError = useCallback((composerError: string | null) => {
    setDraftMap((prev) =>
      patchHomeDraftEntry(prev, activeScopeRef.current, (cur) => ({
        ...cur,
        composerError,
      })),
    );
  }, []);

  const worktreeCallbacks = useHomeWorktreeDraftCallbacks({
    activeScopeRef,
    composerEditorRef,
    clearAttachmentsRef,
    setDraftMap,
    setNoticeVisible,
    setComposerRestoreNonce,
  });

  return {
    quoteScopeId: activeDraftScope,
    draft: currentEntry.draft,
    setDraft,
    richDraft: currentEntry.richDraft,
    setRichDraft,
    composerRestoreNonce,
    composerError: currentEntry.composerError,
    setComposerError,
    noticeVisible,
    setNoticeVisible,
    isSubmitting,
    setIsSubmitting,
    submitGuardRef,
    composerEditorRef,
    clearAttachmentsRef,
    ...worktreeCallbacks,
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

// Focuses the Home composer whenever a navigation request increments `homeComposerFocusNonce`.
function useFocusHomeComposerOnRequest(
  composerEditorRef: React.RefObject<ComposerEditorHandle | null>,
) {
  const homeComposerFocusNonce = useNavigationStore(
    (state) => state.homeComposerFocusNonce,
  );
  useEffect(() => {
    if (homeComposerFocusNonce <= 0) return;
    if (typeof requestAnimationFrame === "function") {
      const frame = requestAnimationFrame(() => {
        composerEditorRef.current?.focus();
      });
      return () => cancelAnimationFrame(frame);
    }
    composerEditorRef.current?.focus();
    return undefined;
  }, [composerEditorRef, homeComposerFocusNonce]);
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
  const isBusy = useWorkspaceCommandBusy(activeWorkspace?.id ?? null);
  const hostActionsAvailable = isDesktopHost();

  const draftState = useHomeDraftState(activeWorkspace?.id ?? null);
  useFocusHomeComposerOnRequest(draftState.composerEditorRef);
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
    scopeKey: homeAttachmentScope(activeWorkspace?.id),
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
    (state) => state.quotesByScope[draftState.quoteScopeId] ?? EMPTY_QUOTES,
  );
  const hasDraft =
    draftState.draft.trim().length > 0 ||
    (draftState.richDraft?.references.length ?? 0) > 0 ||
    (draftState.richDraft?.skills?.length ?? 0) > 0 ||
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
