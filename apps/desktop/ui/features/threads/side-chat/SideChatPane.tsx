/**
 * Right-pane Side Chat view hosted inside `WorkspaceSidePane`.
 * Reuses `ConversationTimeline` (with `isSideChat` suppressing nested side-chat creation) and
 * `ComposerTray` inheriting the parent thread's initial permission mode with independent switching.
 */
import type { ProviderCapabilities, Thread } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowUp, MessageSquareMore, Plus, Square } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { AppSelect } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { ComposerTray } from "@/features/threads/composer";
import { InteractionDock } from "@/features/threads/interactions/InteractionDock";
import { SelectionQuotesStrip } from "@/features/threads/selection-quotes";
import { ConversationTimeline } from "@/features/threads/timeline/ConversationTimeline";
import { EMPTY_TIMELINE_MATCHES } from "@/features/threads/timeline/TimelineTurnRow";
import type { SideChatSidePaneTab } from "@/state";
import { useSideChatSession } from "./useSideChatSession";

export interface SideChatPaneProps {
  tab: SideChatSidePaneTab;
  parentThread: Thread | null;
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
}

// Renders one isolated side-chat session anchored to a parent thread.
export function SideChatPane({
  tab,
  parentThread,
  providerCapabilitiesByInstance,
}: SideChatPaneProps) {
  const { t } = useTranslation();
  const session = useSideChatSession(
    tab,
    parentThread,
    providerCapabilitiesByInstance,
  );

  if (!parentThread) {
    return (
      <EmptyState
        compact
        icon={<MessageSquareMore className="size-4" />}
        title={t("sideChat.defaultTabTitle")}
        description={t("sideChat.parentUnavailable")}
        className="min-h-0 flex-1"
      />
    );
  }

  const isRunning = session.activeTurn !== null;
  const hasPendingInteraction = Boolean(
    tab.childThreadId && session.pendingRequests.length > 0,
  );
  const providerLabel =
    parentThread.instanceDisplayName ?? parentThread.provider.provider;
  const showHistoryBar =
    session.history.length > 0 || tab.childThreadId !== null;
  const submitControl = isRunning ? (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      aria-label={t("thread.stopLabel")}
      onClick={session.handleInterrupt}
      className="size-7 rounded-full"
    >
      <Square className="size-3 fill-current" />
    </Button>
  ) : (
    <Button
      type="button"
      variant="outline"
      size="icon-sm"
      disabled={session.submitting || !session.canSubmitPayload}
      aria-label={t("thread.sendLabel")}
      onClick={() => void session.handleSend()}
      className="size-7 rounded-full"
    >
      {session.submitting ? (
        <AppSpinner className="size-3.5" />
      ) : (
        <ArrowUp className="size-3.5" />
      )}
    </Button>
  );

  return (
    <div
      data-testid="side-chat-pane"
      className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background"
    >
      {showHistoryBar && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-3 py-1.5">
          <div className="flex min-w-0 items-center gap-2">
            {session.history.length > 0 && (
              <AppSelect
                value={tab.childThreadId ?? ""}
                onValueChange={(next) => {
                  if (next) session.handleSelectHistory(next);
                }}
                ariaLabel={t("sideChat.historyPlaceholder")}
                placeholder={t("sideChat.historyPlaceholder")}
                triggerClassName="h-7 w-40 min-w-0"
                options={session.history.map((item) => ({
                  value: item.id,
                  label: item.title ?? t("sideChat.defaultTabTitle"),
                }))}
              />
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={session.handleNewSideChat}
            className="h-7 shrink-0 gap-1"
          >
            <Plus className="size-3.5" />
            <span>{t("sideChat.newButton")}</span>
          </Button>
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {session.rows.length === 0 ? (
          <EmptyState
            compact
            icon={<MessageSquareMore className="size-4" />}
            title={t("sideChat.emptyTitle")}
            description={t("sideChat.emptyDescription")}
            className="min-h-0 flex-1"
          />
        ) : (
          <ConversationTimeline
            threadId={tab.childThreadId ?? tab.tabId}
            rows={session.rows}
            isStreaming={isRunning}
            isSideChat
            retryDisabled={isRunning || session.submitting}
            onRetryTurn={session.handleRetryTurn}
            searchQuery=""
            matches={EMPTY_TIMELINE_MATCHES}
            activeMatchIndex={-1}
            jumpNonce={0}
            executionPath={parentThread.worktreePath ?? parentThread.workspace}
          />
        )}
      </div>

      {hasPendingInteraction && tab.childThreadId && (
        <InteractionDock
          key={tab.childThreadId}
          threadId={tab.childThreadId}
          requests={session.pendingRequests}
          snapshotHydrated={session.snapshot !== null}
          workspacePath={parentThread.worktreePath ?? parentThread.workspace}
          compact
        />
      )}

      <div className={cn("shrink-0 p-2.5", hasPendingInteraction && "hidden")}>
        <ComposerTray
          editorKey={`side-chat:${tab.tabId}`}
          editorRef={session.editorRef}
          workspacePath={parentThread.worktreePath ?? parentThread.workspace}
          workspaceId={parentThread.workspaceId}
          worktreePath={parentThread.worktreePath}
          workspaceAvailable={parentThread.executionRootAvailable}
          providerSettings={parentThread.provider}
          providerCapabilities={session.resolvedCapabilities}
          providerLabel={providerLabel}
          permissionMode={session.permissionMode}
          modelId={session.modelId}
          reasoningEffort={session.reasoningEffort}
          draft={session.draft}
          richDraft={session.richDraft}
          placeholder={t("sideChat.composerPlaceholder")}
          ariaLabel={t("sideChat.defaultTabTitle")}
          minRows={2}
          submitOnEnter={!isRunning}
          referenceInserterEnabled={false}
          plusDisabled={false}
          shortcutsEnabled={false}
          attachments={session.attachments}
          hasQuotes={session.quotes.length > 0}
          topNotices={
            <SelectionQuotesStrip
              quotes={session.quotes}
              onRemove={session.handleRemoveQuote}
            />
          }
          errorMessage={session.sendError}
          onDismissError={() => session.setSendError(null)}
          onDraftChange={session.handleDraftChange}
          onSubmit={() => void session.handleSend()}
          onPermissionModeChange={(mode) =>
            void session.handlePermissionModeChange(mode)
          }
          onExecutionSettingsChange={(next) =>
            void session.handleExecutionSettingsChange(next)
          }
          className="relative flex flex-col gap-2.5 rounded-xl border-[0.5px] border-input-border bg-input p-3 shadow-composer-soft transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
          submitControl={submitControl}
        />
      </div>
    </div>
  );
}
