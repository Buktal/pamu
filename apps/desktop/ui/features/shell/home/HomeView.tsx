/**
 * Renders the centered home workbench canvas.
 * Features a subtle brand watermark, time-of-day greeting, double-layered composer with workspace/branch
 * and multi-provider controls powered by the shared `ComposerTray`, and starter prompt chips.
 */

import { ArrowUp } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppTooltipContent } from "@/components/Overlays";
import { BrandWatermark } from "@/components/shell-chrome";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipTrigger } from "@/components/ui/tooltip";
import { ComposerExtensionsButton } from "@/features/extensions";
import { ComposerTray } from "@/features/threads/composer";
import {
  openWorkspaceWithPicker,
  relocateWorkspaceWithPicker,
} from "@/features/workspace";
import { WorktreeCreationStage } from "@/features/workspace/worktree-creation";
import { HomeHeaderControls } from "./HomeHeaderControls";
import { HomeStarterChips } from "./HomeStarterChips";
import { useHomeComposerState } from "./useHomeComposerState";

// Primary workspace home stage hosting the greeting, layered composer, and quick starter pills.
export function HomeView() {
  const { t } = useTranslation();
  const {
    selectWorkspace,
    openProviderSettings,
    workspaces,
    activeWorkspace,
    hostActionsAvailable,
    draft,
    setDraft,
    richDraft,
    setRichDraft,
    composerRestoreNonce,
    composerError,
    setComposerError,
    noticeVisible,
    setNoticeVisible,
    submitGuardRef,
    composerEditorRef,
    worktreeState,
    selectedExistingWorktreePath,
    attachments,
    hasDraft,
    busy,
    adaptiveGreeting,
    greetingText,
    workspaceMissing,
    needsSetup,
    noticeText,
    handleCreateOrPrompt,
    resolvedActiveInstance,
    activeInstanceId,
    activeProviderSettings,
    activeBadge,
    activeShortName,
    selectedPermissionMode,
    selectedModelId,
    selectedReasoningEffort,
    providerSwitcher,
    handlePermissionModeChange,
    handleExecutionSettingsChange,
  } = useHomeComposerState();

  if (worktreeState.pendingCreation) {
    return (
      <WorktreeCreationStage
        creation={worktreeState.pendingCreation}
        busyAction={worktreeState.creationActionBusy}
        onCancel={worktreeState.cancelPendingCreation}
        onRetry={worktreeState.retryPendingCreation}
        onContinueMain={() =>
          void worktreeState.continuePendingInMainWorkspace()
        }
        onDiscardDraft={worktreeState.discardPendingCreationAndRestoreDraft}
      />
    );
  }

  return (
    <div
      data-testid="home-view"
      className="relative flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-6 [container-type:size]"
    >
      <div
        aria-hidden="true"
        className="min-h-[52px] w-full shrink basis-[29cqh]"
      />

      <div
        ref={adaptiveGreeting.containerRef}
        className="relative z-10 flex w-full max-w-2xl flex-col items-center"
      >
        <div className="relative mb-10 flex w-full flex-col items-center justify-center sm:mb-8">
          <div
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-1/2 -mt-14 aspect-square w-[min(56vw,17rem)] -translate-x-1/2 -translate-y-1/2"
          >
            <BrandWatermark className="size-full" />
          </div>
          <h1
            ref={adaptiveGreeting.headingRef}
            data-testid="home-greeting"
            className="pamu-home-greeting relative z-10 w-full px-4 text-center font-medium text-foreground"
          >
            {greetingText}
          </h1>
        </div>

        <div className="relative flex w-full flex-col rounded-2xl bg-surface shadow-composer-soft">
          <HomeHeaderControls
            workspaces={workspaces}
            activeWorkspace={activeWorkspace}
            workspaceMissing={workspaceMissing}
            hostActionsAvailable={hostActionsAvailable}
            activeInstance={resolvedActiveInstance}
            activeShortName={activeShortName}
            needsSetup={needsSetup}
            noticeVisible={noticeVisible}
            noticeText={noticeText}
            worktreeSelection={worktreeState.worktreeSelection}
            worktreeDisabled={busy}
            onChangeWorktreeSelection={(next) => {
              worktreeState.setWorktreeSelection(next);
              if (composerError) setComposerError(null);
            }}
            onSelectWorkspace={(id) => {
              selectWorkspace(id);
              setNoticeVisible(false);
            }}
            onOpenWorkspacePicker={() => void openWorkspaceWithPicker()}
            onRelocateWorkspace={(id) => void relocateWorkspaceWithPicker(id)}
            onOpenProviderSettings={openProviderSettings}
          />

          <ComposerTray
            editorKey={`home-composer-${composerRestoreNonce}`}
            editorRef={composerEditorRef}
            workspacePath={
              selectedExistingWorktreePath ?? activeWorkspace?.path ?? null
            }
            workspaceId={activeWorkspace?.id ?? null}
            worktreePath={selectedExistingWorktreePath}
            workspaceAvailable={Boolean(activeWorkspace?.available)}
            providerSettings={activeProviderSettings}
            providerCapabilities={resolvedActiveInstance.capabilities}
            providerLabel={activeShortName}
            providerDotClass={activeBadge.dotClass}
            permissionMode={selectedPermissionMode}
            modelId={selectedModelId}
            reasoningEffort={selectedReasoningEffort}
            draft={draft}
            richDraft={richDraft}
            placeholder={t("home.composerPlaceholder")}
            ariaLabel={t("home.composerLabel")}
            minRows={2}
            referenceInserterEnabled
            plusDisabled={busy}
            permissionDisabled={busy}
            modelDisabled={busy}
            attachments={attachments}
            providerSwitcher={providerSwitcher}
            className="relative flex flex-col gap-3 rounded-2xl border-[0.5px] border-input-border bg-input p-3 transition-colors hover:border-input-border-hover focus-within:border-input-border-focused"
            topNotices={
              noticeVisible && needsSetup ? (
                <div className="border-b border-border-subtle pb-2 text-xs text-warning">
                  {noticeText}
                </div>
              ) : null
            }
            errorMessage={composerError}
            errorTestId="home-composer-error"
            errorPaddingClassName="pb-2"
            onDismissError={() => setComposerError(null)}
            onDraftChange={(change) => {
              setDraft(change.text);
              setRichDraft({
                editorStateJson: change.editorStateJson,
                references: change.references,
              });
              submitGuardRef.current.onDraftChanged(change.text);
              if (noticeVisible) setNoticeVisible(false);
              if (composerError && !change.hasInvalidReferences) {
                setComposerError(null);
              }
            }}
            onSubmit={() => {
              if (hasDraft) void handleCreateOrPrompt();
            }}
            onPermissionModeChange={handlePermissionModeChange}
            onExecutionSettingsChange={handleExecutionSettingsChange}
            onOpenProviderSettings={() =>
              openProviderSettings(activeInstanceId)
            }
            extensionsControl={
              <ComposerExtensionsButton
                workspaceId={activeWorkspace?.id ?? null}
                worktreePath={selectedExistingWorktreePath}
                providerInstanceId={
                  activeProviderSettings.instanceId ??
                  activeProviderSettings.provider
                }
                externalMcpSupported={
                  resolvedActiveInstance.capabilities.externalMcp
                }
                disabled={busy}
              />
            }
            submitControl={
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      type="button"
                      variant={hasDraft ? "default" : "outline"}
                      size="icon"
                      aria-label={
                        hasDraft ? t("home.send") : t("home.createEmptyThread")
                      }
                      disabled={
                        busy ||
                        workspaceMissing ||
                        !attachments.guard.canSubmit ||
                        (!activeWorkspace && !hasDraft)
                      }
                      onClick={() => void handleCreateOrPrompt()}
                      className="shrink-0 rounded-full"
                    />
                  }
                >
                  {busy ? <Spinner /> : <ArrowUp />}
                </TooltipTrigger>
                <AppTooltipContent side="top">
                  {hasDraft ? t("home.send") : t("home.createEmptyThread")}
                </AppTooltipContent>
              </Tooltip>
            }
          />
        </div>

        <HomeStarterChips
          className="mt-6"
          onSelectPrompt={(prompt) => {
            setDraft(prompt);
            composerEditorRef.current?.setText(prompt);
            setNoticeVisible(false);
          }}
        />
      </div>

      <div aria-hidden="true" className="min-h-[16px] flex-1 shrink-0" />
    </div>
  );
}
