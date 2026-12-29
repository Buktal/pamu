/**
 * Stateful session hook powering one right-pane `SideChatPane` tab.
 * Retains an independent projection stream lease, inherits the parent thread's initial permission
 * mode with independent switching, and routes submissions through `submitComposerTurn` without
 * overwriting sticky `lastPermissionMode`.
 */
import type {
  PermissionMode,
  ProviderCapabilities,
  Thread,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createThread,
  interruptTurn,
  listSideChats,
  setThreadExecutionSettings,
} from "@/agent/client";
import {
  isTurnStatusActive,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import {
  type ComposerEditorChange,
  type ComposerEditorHandle,
  useProviderCapabilitiesMap,
} from "@/features/threads/composer";
import {
  readComposerSubmissionSnapshot,
  submitComposerTurn,
  type TurnSubmitGuard,
  threadSubmitRegistry,
} from "@/features/threads/submission";
import { resolveThreadComposerCapabilities } from "@/features/threads/threadViewProps";
import { buildTimelineRows } from "@/features/threads/timeline/timelineModel";
import { extractErrorMessage } from "@/i18n";
import {
  formatSideChatTabTitle,
  type SelectionQuoteItem,
  serializePromptWithQuotes,
} from "@/lib/selection-quotes";
import { deduplicateSkillReferences } from "@/lib/skillUtils";
import {
  appToast,
  type ComposerRichDraftPayload,
  hasRichDraftTokens,
  type SideChatSidePaneTab,
  useLayoutStore,
  useSelectionQuoteStore,
} from "@/state";

const EMPTY_QUOTES: readonly SelectionQuoteItem[] = [];

// Loads persisted side-chat threads anchored to `parentThreadId` for quick history switching.
function usePersistedSideChats(parentThreadId: string, refreshNonce: number) {
  const { t } = useTranslation();
  const [history, setHistory] = useState<Thread[]>([]);

  useEffect(() => {
    void refreshNonce;
    let active = true;
    void listSideChats(parentThreadId)
      .then((threads) => {
        if (active) setHistory(threads);
      })
      .catch((error) => {
        if (active) {
          appToast.error(
            extractErrorMessage(error) || t("sideChat.loadFailed"),
          );
        }
      });
    return () => {
      active = false;
    };
  }, [parentThreadId, refreshNonce, t]);

  return history;
}

// Lazily creates a child side-chat thread, migrates draft quotes, and binds the tab.
async function ensureSideChatChildThread(params: {
  tab: SideChatSidePaneTab;
  parentThread: Thread;
  quoteScopeId: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  titleHint: string;
  defaultTabTitle: string;
}): Promise<{ threadId: string; createdNew: boolean }> {
  if (params.tab.childThreadId) {
    return { threadId: params.tab.childThreadId, createdNew: false };
  }
  const created = await createThread({
    workspace: params.parentThread.workspace,
    worktreePath: params.parentThread.worktreePath,
    worktreeBranch: params.parentThread.worktreeBranch,
    provider: params.parentThread.provider,
    instanceId: params.parentThread.instanceId,
    permissionMode: params.permissionMode,
    modelId: params.modelId,
    reasoningEffort: params.reasoningEffort,
    sideChatParentThreadId: params.parentThread.id,
  });
  // Migrate draft quotes into the child scope before binding so failed sends retain them there.
  useSelectionQuoteStore.getState().moveQuotes(params.quoteScopeId, created.id);
  threadSubmitRegistry.clear(params.tab.tabId);
  const nextTitle = formatSideChatTabTitle(
    params.titleHint,
    params.defaultTabTitle,
  );
  useLayoutStore
    .getState()
    .bindSideChatTabThread(params.tab.tabId, created.id, nextTitle);
  return { threadId: created.id, createdNew: true };
}

// Dispatches one side-chat submission through `submitComposerTurn` with lazy child creation.
async function runSideChatSubmission(params: {
  tab: SideChatSidePaneTab;
  parentThread: Thread;
  quoteScopeId: string;
  draft: string;
  richDraft: ComposerRichDraftPayload | null;
  editor: ComposerEditorHandle | null;
  guard: TurnSubmitGuard;
  canSubmit: boolean;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  defaultTabTitle: string;
  fallbackError: string;
  setSubmitting: (submitting: boolean) => void;
  setSendError: (error: string | null) => void;
  onCreatedThread: () => void;
  onSent: () => void;
}): Promise<void> {
  const currentSnapshot = readComposerSubmissionSnapshot({
    editorHandle: params.editor,
    fallbackText: params.draft,
    fallbackRichDraft: params.richDraft,
  });
  const activeQuotes =
    useSelectionQuoteStore.getState().quotesByScope[params.quoteScopeId] ?? [];
  const titleHint =
    currentSnapshot.prompt.trim() ||
    activeQuotes[0]?.text ||
    (currentSnapshot.skills ?? []).map((skill) => `$${skill.name}`).join(" ");
  await submitComposerTurn({
    canSubmit: params.canSubmit,
    guard: params.guard,
    workspacePath:
      params.parentThread.worktreePath ?? params.parentThread.workspace,
    workspaceId: params.parentThread.workspaceId,
    worktreePath: params.parentThread.worktreePath,
    quoteScopeId: params.quoteScopeId,
    resolveActiveQuoteScopeId: (resolvedThreadId) => resolvedThreadId,
    persistExecutionDefaults: false,
    execution: {
      instanceId:
        params.parentThread.instanceId ?? params.parentThread.provider.provider,
      permissionMode: params.permissionMode,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
    },
    readSnapshot: () => currentSnapshot,
    readReadyAttachments: () => [],
    applyReferenceValidations: (validations) =>
      params.editor?.applyReferenceValidations(validations) ?? 0,
    resolveTargetThreadId: async () => {
      const ensured = await ensureSideChatChildThread({
        tab: params.tab,
        parentThread: params.parentThread,
        quoteScopeId: params.quoteScopeId,
        permissionMode: params.permissionMode,
        modelId: params.modelId,
        reasoningEffort: params.reasoningEffort,
        titleHint,
        defaultTabTitle: params.defaultTabTitle,
      });
      if (ensured.createdNew) params.onCreatedThread();
      return ensured.threadId;
    },
    onSubmittingChange: params.setSubmitting,
    onBeforeSend: () => params.setSendError(null),
    onSuccess: () => {
      params.onSent();
    },
    onFailure: (message) => params.setSendError(message),
    fallbackError: params.fallbackError,
  });
}

// Normalizes an editor change snapshot into a `ComposerRichDraftPayload` when rich tokens exist.
function toSideChatRichDraft(
  change: ComposerEditorChange,
): ComposerRichDraftPayload | null {
  const skills = deduplicateSkillReferences(change.skills);
  if (
    change.editorStateJson.length === 0 &&
    change.references.length === 0 &&
    skills.length === 0
  ) {
    return null;
  }
  return {
    editorStateJson: change.editorStateJson,
    references: change.references,
    ...(skills.length > 0 ? { skills } : {}),
  };
}

interface UseSideChatActionsParams {
  tab: SideChatSidePaneTab;
  parentThread: Thread | null;
  quoteScopeId: string;
  quotes: readonly SelectionQuoteItem[];
  history: readonly Thread[];
  activeTurnId: string | null;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  onCreatedThread: () => void;
}

// Binds tab-level interrupt, history switching, and new draft creation handlers for a side-chat tab.
function useSideChatTabControls(params: UseSideChatActionsParams) {
  const { t } = useTranslation();
  const handleInterrupt = useCallback(() => {
    if (params.tab.childThreadId && params.activeTurnId) {
      void interruptTurn({
        threadId: params.tab.childThreadId,
        turnId: params.activeTurnId,
      });
    }
  }, [params.activeTurnId, params.tab.childThreadId]);
  const handleSelectHistory = useCallback(
    (childId: string) => {
      const selected = params.history.find((item) => item.id === childId);
      if (!selected) return;
      useLayoutStore.getState().openSideChatTab({
        parentThreadId: params.tab.parentThreadId,
        childThreadId: selected.id,
        title: selected.title ?? t("sideChat.defaultTabTitle"),
      });
    },
    [params.history, params.tab.parentThreadId, t],
  );
  const handleNewSideChat = useCallback(() => {
    useLayoutStore.getState().openSideChatTab({
      parentThreadId: params.tab.parentThreadId,
      childThreadId: null,
      title: t("sideChat.defaultTabTitle"),
    });
  }, [params.tab.parentThreadId, t]);
  return { handleInterrupt, handleSelectHistory, handleNewSideChat };
}

// Manages draft text, idempotent submission through `submitComposerTurn`, and tab history actions.
function useSideChatActions(params: UseSideChatActionsParams) {
  const { t } = useTranslation();
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const submitGuard = threadSubmitRegistry.get(params.quoteScopeId);
  const [draft, setDraft] = useState("");
  const [richDraft, setRichDraft] = useState<ComposerRichDraftPayload | null>(
    null,
  );
  const [sendError, setSendError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleDraftChange = useCallback(
    (change: ComposerEditorChange) => {
      setDraft(change.text);
      setRichDraft(toSideChatRichDraft(change));
      const pendingQuotes =
        useSelectionQuoteStore.getState().quotesByScope[params.quoteScopeId] ??
        [];
      submitGuard.onDraftChanged(
        serializePromptWithQuotes(change.text, pendingQuotes),
      );
    },
    [params.quoteScopeId, submitGuard],
  );
  const handleRemoveQuote = useCallback(
    (quoteId: string) =>
      useSelectionQuoteStore
        .getState()
        .removeQuote(params.quoteScopeId, quoteId),
    [params.quoteScopeId],
  );
  const handleSend = useCallback(async () => {
    if (!params.parentThread) {
      setSendError(t("sideChat.parentUnavailable"));
      return;
    }
    await runSideChatSubmission({
      tab: params.tab,
      parentThread: params.parentThread,
      quoteScopeId: params.quoteScopeId,
      draft,
      richDraft,
      editor: editorRef.current,
      guard: submitGuard,
      canSubmit: !submitting && params.activeTurnId === null,
      permissionMode: params.permissionMode,
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      defaultTabTitle: t("sideChat.defaultTabTitle"),
      fallbackError: t("sideChat.createFailed"),
      setSubmitting,
      setSendError,
      onCreatedThread: params.onCreatedThread,
      onSent: () => {
        setDraft("");
        setRichDraft(null);
        editorRef.current?.clear();
      },
    });
  }, [
    draft,
    params.activeTurnId,
    params.modelId,
    params.onCreatedThread,
    params.parentThread,
    params.permissionMode,
    params.quoteScopeId,
    params.reasoningEffort,
    params.tab,
    richDraft,
    submitGuard,
    submitting,
    t,
  ]);
  const tabControls = useSideChatTabControls(params);

  return {
    editorRef,
    draft,
    richDraft,
    canSubmitPayload:
      draft.trim().length > 0 ||
      hasRichDraftTokens(richDraft) ||
      params.quotes.length > 0,
    sendError,
    setSendError,
    submitting,
    handleDraftChange,
    handleRemoveQuote,
    handleSend,
    ...tabControls,
  };
}

// Manages draft and persisted permission-mode selection for a side-chat tab.
function useSideChatPermissionMode(params: {
  childThreadId: string | null;
  parentPermissionMode: PermissionMode | undefined;
  snapshotPermissionMode: PermissionMode | undefined;
}) {
  const { t } = useTranslation();
  const [draftPermissionMode, setDraftPermissionMode] =
    useState<PermissionMode>(params.parentPermissionMode ?? "ask");
  const permissionMode: PermissionMode =
    params.snapshotPermissionMode ?? draftPermissionMode;

  const handlePermissionModeChange = useCallback(
    async (nextMode: PermissionMode) => {
      setDraftPermissionMode(nextMode);
      if (!params.childThreadId) return;
      try {
        await setThreadExecutionSettings({
          threadId: params.childThreadId,
          permissionMode: nextMode,
        });
      } catch (error) {
        setDraftPermissionMode(
          params.snapshotPermissionMode ?? params.parentPermissionMode ?? "ask",
        );
        appToast.error(
          extractErrorMessage(error) || t("permission.updateFailed"),
        );
      }
    },
    [
      params.childThreadId,
      params.parentPermissionMode,
      params.snapshotPermissionMode,
      t,
    ],
  );

  return { permissionMode, handlePermissionModeChange };
}

// Tracks model and reasoning overrides for a draft or persisted side chat.
function useSideChatExecutionSettings(params: {
  childThreadId: string | null;
  parentModelId?: string | null;
  parentReasoningEffort?: string | null;
  snapshotModelId?: string | null;
  snapshotReasoningEffort?: string | null;
  hasSnapshot: boolean;
}) {
  const [draftModelId, setDraftModelId] = useState<string | null>(
    params.parentModelId ?? null,
  );
  const [draftReasoningEffort, setDraftReasoningEffort] = useState<
    string | null
  >(params.parentReasoningEffort ?? null);
  const modelId = params.hasSnapshot
    ? (params.snapshotModelId ?? null)
    : draftModelId;
  const reasoningEffort = params.hasSnapshot
    ? (params.snapshotReasoningEffort ?? null)
    : draftReasoningEffort;

  const { t } = useTranslation();
  const handleExecutionSettingsChange = useCallback(
    async (next: {
      modelId: string | null;
      reasoningEffort: string | null;
    }) => {
      setDraftModelId(next.modelId);
      setDraftReasoningEffort(next.reasoningEffort);
      if (!params.childThreadId) return;
      try {
        await setThreadExecutionSettings({
          threadId: params.childThreadId,
          modelId: next.modelId,
          reasoningEffort: next.reasoningEffort,
        });
      } catch (error) {
        appToast.error(
          extractErrorMessage(error) || t("composer.modelPickerUpdateFailed"),
        );
      }
    },
    [params.childThreadId, t],
  );

  return { modelId, reasoningEffort, handleExecutionSettingsChange };
}

// Coordinates one draft or persisted side-chat session bound to `tab`.
export function useSideChatSession(
  tab: SideChatSidePaneTab,
  parentThread: Thread | null,
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >,
) {
  const [historyNonce, setHistoryNonce] = useState(0);
  const quoteScopeId = tab.childThreadId ?? tab.tabId;
  const quotes = useSelectionQuoteStore(
    (state) => state.quotesByScope[quoteScopeId] ?? EMPTY_QUOTES,
  );
  const focusSeq = useSelectionQuoteStore(
    (state) => state.focusSeqByScope[quoteScopeId] ?? 0,
  );
  const history = usePersistedSideChats(tab.parentThreadId, historyNonce);
  const projection = useThreadProjection(tab.childThreadId);
  const parentProjection = useThreadProjection(parentThread?.id ?? null);
  const driverCapabilitiesMap = useProviderCapabilitiesMap();
  const snapshot = projection?.snapshot ?? null;
  const { modelId, reasoningEffort, handleExecutionSettingsChange } =
    useSideChatExecutionSettings({
      childThreadId: tab.childThreadId,
      parentModelId: parentThread?.modelId,
      parentReasoningEffort: parentThread?.reasoningEffort,
      snapshotModelId: snapshot?.thread.modelId,
      snapshotReasoningEffort: snapshot?.thread.reasoningEffort,
      hasSnapshot: snapshot !== null,
    });
  const { permissionMode, handlePermissionModeChange } =
    useSideChatPermissionMode({
      childThreadId: tab.childThreadId,
      parentPermissionMode: parentThread?.permissionMode,
      snapshotPermissionMode: snapshot?.thread.permissionMode,
    });

  useEffect(() => {
    if (!tab.childThreadId) return;
    return threadProjectionStore
      .getState()
      .retainThreadLease(tab.childThreadId);
  }, [tab.childThreadId]);

  const resolvedCapabilities = useMemo(() => {
    if (!parentThread) return null;
    const definedInstanceCaps: Record<string, ProviderCapabilities> = {};
    if (providerCapabilitiesByInstance) {
      for (const [id, caps] of Object.entries(providerCapabilitiesByInstance)) {
        if (caps) definedInstanceCaps[id] = caps;
      }
    }
    const capabilitySnapshot = snapshot?.capabilities
      ? snapshot
      : (parentProjection?.snapshot ?? snapshot);
    return resolveThreadComposerCapabilities(
      parentThread,
      capabilitySnapshot,
      null,
      definedInstanceCaps,
      driverCapabilitiesMap,
    );
  }, [
    driverCapabilitiesMap,
    parentProjection?.snapshot,
    parentThread,
    providerCapabilitiesByInstance,
    snapshot,
  ]);

  const rows = useMemo(
    () =>
      snapshot
        ? buildTimelineRows(
            snapshot.turns,
            snapshot.requests[0]?.turnId ?? null,
          )
        : [],
    [snapshot],
  );
  const activeTurn = useMemo(
    () =>
      snapshot?.turns.find((turn) => isTurnStatusActive(turn.status)) ?? null,
    [snapshot],
  );
  const onCreatedThread = useCallback(() => setHistoryNonce((n) => n + 1), []);
  const actions = useSideChatActions({
    tab,
    parentThread,
    quoteScopeId,
    quotes,
    history,
    activeTurnId: activeTurn?.id ?? null,
    permissionMode,
    modelId,
    reasoningEffort,
    onCreatedThread,
  });

  useEffect(() => {
    if (focusSeq > 0) actions.editorRef.current?.focus();
  }, [actions.editorRef, focusSeq]);

  return {
    ...actions,
    quotes,
    history,
    rows,
    activeTurn,
    resolvedCapabilities,
    permissionMode,
    handlePermissionModeChange,
    modelId,
    reasoningEffort,
    handleExecutionSettingsChange,
  };
}
