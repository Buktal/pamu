/**
 * Stateful session hook powering one right-pane read-only `SideChatPane` tab.
 * Fetches persisted side chats for the parent thread, lazily creates a read-only child thread on
 * first submission, binds it to the active tab, sends turns with serialized quotes, and handles stop.
 */
import type {
  SkillReference,
  Thread,
  WorkspaceReference,
} from "@pamu/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  createThread,
  interruptTurn,
  listSideChats,
  sendTurn,
} from "@/agent/client";
import {
  isTurnStatusActive,
  threadProjectionStore,
  useThreadProjection,
} from "@/agent/projection";
import type {
  ComposerEditorChange,
  ComposerEditorHandle,
} from "@/features/threads/composer";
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

// Lazily creates a read-only child side-chat thread if needed and dispatches one serialized turn.
async function dispatchSideChatTurn(params: {
  tab: SideChatSidePaneTab;
  parentThread: Thread;
  rawPrompt: string;
  references: readonly WorkspaceReference[];
  skills: readonly SkillReference[];
  quotes: readonly SelectionQuoteItem[];
  quoteScopeId: string;
  modelId: string | null;
  reasoningEffort: string | null;
  defaultTabTitle: string;
}): Promise<boolean> {
  let targetThreadId = params.tab.childThreadId;
  let createdNew = false;
  if (!targetThreadId) {
    const created = await createThread({
      workspace: params.parentThread.workspace,
      worktreePath: params.parentThread.worktreePath,
      worktreeBranch: params.parentThread.worktreeBranch,
      provider: params.parentThread.provider,
      instanceId: params.parentThread.instanceId,
      permissionMode: "read_only",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
      sideChatParentThreadId: params.parentThread.id,
    });
    targetThreadId = created.id;
    createdNew = true;
    // Migrate draft quotes into the newly created child scope before binding the tab so a
    // failed first `sendTurn` never strands quotes under the old draft tab scope.
    useSelectionQuoteStore
      .getState()
      .moveQuotes(params.quoteScopeId, created.id);
    const nextTitle = formatSideChatTabTitle(
      params.rawPrompt.trim() ||
        params.quotes[0]?.text ||
        params.skills.map((skill) => `$${skill.name}`).join(" ") ||
        "",
      params.defaultTabTitle,
    );
    useLayoutStore
      .getState()
      .bindSideChatTabThread(params.tab.tabId, created.id, nextTitle);
    await threadProjectionStore.getState().activateThread(created.id);
  }
  const serialized = serializePromptWithQuotes(params.rawPrompt, params.quotes);
  await sendTurn({
    threadId: targetThreadId,
    turnId: crypto.randomUUID(),
    input: {
      prompt: serialized,
      attachments: [],
      references: [...params.references],
      skills: deduplicateSkillReferences(params.skills),
      permissionMode: "read_only",
      modelId: params.modelId,
      reasoningEffort: params.reasoningEffort,
    },
  });
  useSelectionQuoteStore.getState().clearQuotes(targetThreadId);
  return createdNew;
}

// Reads a consistent side-chat submission payload from the live Lexical handle and quote store.
function readSideChatDraftPayload(
  editor: ComposerEditorHandle | null,
  fallbackDraft: string,
  quoteScopeId: string,
) {
  const snapshot = editor?.getSnapshot() ?? null;
  const rawPrompt = snapshot?.text ?? fallbackDraft;
  const references = snapshot?.references ?? [];
  const skills = deduplicateSkillReferences(snapshot?.skills ?? []);
  const quotes =
    useSelectionQuoteStore.getState().quotesByScope[quoteScopeId] ?? [];
  const isEmpty =
    rawPrompt.trim().length === 0 &&
    references.length === 0 &&
    skills.length === 0 &&
    quotes.length === 0;
  return { rawPrompt, references, skills, quotes, isEmpty };
}

// Manages draft text, lazy thread creation, and turn submission for one side-chat tab.
function useSideChatActions(params: {
  tab: SideChatSidePaneTab;
  parentThread: Thread | null;
  quoteScopeId: string;
  history: readonly Thread[];
  activeTurnId: string | null;
  modelId: string | null;
  reasoningEffort: string | null;
  onCreatedThread: () => void;
}) {
  const {
    tab,
    parentThread,
    quoteScopeId,
    history,
    activeTurnId,
    modelId,
    reasoningEffort,
    onCreatedThread,
  } = params;
  const { t } = useTranslation();
  const editorRef = useRef<ComposerEditorHandle | null>(null);
  const [draft, setDraft] = useState("");
  const [sendError, setSendError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleDraftChange = useCallback(
    (change: ComposerEditorChange) => setDraft(change.text),
    [],
  );
  const handleRemoveQuote = useCallback(
    (quoteId: string) =>
      useSelectionQuoteStore.getState().removeQuote(quoteScopeId, quoteId),
    [quoteScopeId],
  );
  const handleSend = useCallback(async () => {
    if (submitting || activeTurnId !== null) return;
    if (!parentThread) {
      setSendError(t("sideChat.parentUnavailable"));
      return;
    }
    const payload = readSideChatDraftPayload(
      editorRef.current,
      draft,
      quoteScopeId,
    );
    if (payload.isEmpty) return;
    setSubmitting(true);
    setSendError(null);
    try {
      const createdNew = await dispatchSideChatTurn({
        tab,
        parentThread,
        rawPrompt: payload.rawPrompt,
        references: payload.references,
        skills: payload.skills,
        quotes: payload.quotes,
        quoteScopeId,
        modelId,
        reasoningEffort,
        defaultTabTitle: t("sideChat.defaultTabTitle"),
      });
      if (createdNew) onCreatedThread();
      setDraft("");
      editorRef.current?.clear();
    } catch (error) {
      setSendError(extractErrorMessage(error) || t("sideChat.createFailed"));
    } finally {
      setSubmitting(false);
    }
  }, [
    activeTurnId,
    draft,
    modelId,
    onCreatedThread,
    parentThread,
    quoteScopeId,
    reasoningEffort,
    submitting,
    t,
    tab,
  ]);
  const handleInterrupt = useCallback(() => {
    if (tab.childThreadId && activeTurnId) {
      void interruptTurn({ threadId: tab.childThreadId, turnId: activeTurnId });
    }
  }, [activeTurnId, tab.childThreadId]);
  const handleSelectHistory = useCallback(
    (childId: string) => {
      const selected = history.find((item) => item.id === childId);
      if (!selected) return;
      useLayoutStore.getState().openSideChatTab({
        parentThreadId: tab.parentThreadId,
        childThreadId: selected.id,
        title: selected.title ?? t("sideChat.defaultTabTitle"),
      });
    },
    [history, t, tab.parentThreadId],
  );
  const handleNewSideChat = useCallback(() => {
    useLayoutStore.getState().openSideChatTab({
      parentThreadId: tab.parentThreadId,
      childThreadId: null,
      title: t("sideChat.defaultTabTitle"),
    });
  }, [t, tab.parentThreadId]);

  return {
    editorRef,
    draft,
    sendError,
    setSendError,
    submitting,
    handleDraftChange,
    handleRemoveQuote,
    handleSend,
    handleInterrupt,
    handleSelectHistory,
    handleNewSideChat,
  };
}

// Coordinates one draft or persisted read-only side-chat session bound to `tab`.
export function useSideChatSession(
  tab: SideChatSidePaneTab,
  parentThread: Thread | null,
) {
  const [historyNonce, setHistoryNonce] = useState(0);
  const [modelId, setModelId] = useState<string | null>(
    parentThread?.modelId ?? null,
  );
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(
    parentThread?.reasoningEffort ?? null,
  );
  const quoteScopeId = tab.childThreadId ?? tab.tabId;
  const quotes = useSelectionQuoteStore(
    (state) => state.quotesByScope[quoteScopeId] ?? EMPTY_QUOTES,
  );
  const focusSeq = useSelectionQuoteStore(
    (state) => state.focusSeqByScope[quoteScopeId] ?? 0,
  );
  const history = usePersistedSideChats(tab.parentThreadId, historyNonce);
  const projection = useThreadProjection(tab.childThreadId);
  const snapshot = projection?.snapshot ?? null;

  useEffect(() => {
    if (tab.childThreadId) {
      void threadProjectionStore.getState().activateThread(tab.childThreadId);
    }
  }, [tab.childThreadId]);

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
    history,
    activeTurnId: activeTurn?.id ?? null,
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
    modelId,
    reasoningEffort,
    setModelId,
    setReasoningEffort,
  };
}
