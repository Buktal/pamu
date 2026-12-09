/**
 * Desktop exit confirmation dialog showing active turns, pending approval/question
 * requests, and unsaved workspace file buffers. Offers Save all & quit / Discard & quit / Return to editing
 * whenever unsaved buffers exist (including with zero active turns), and switches into a non-dismissible
 * settling state once bounded shutdown begins.
 */

import type { RuntimeExitSummary } from "@pamu/contracts";
import { Save } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { Spinner } from "@/components/ui/spinner";
import {
  classifyExitContinuationMode,
  type ExitContinuationMode,
} from "@/features/shell/lifecycle/continuationBarrier";
import { ExitPendingWorkSummary } from "@/features/shell/lifecycle/ExitPendingWorkSummary";
import { useLifecycleStore } from "@/features/shell/lifecycle/lifecycleStore";
import type { TranslationKey } from "@/i18n";

export interface ExitConfirmDialogBodyProps {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  exitSaving: boolean;
  onCancelExit: () => void;
  onConfirmExit: () => void;
  onSaveAllAndExit: () => void;
  onDiscardUnsavedAndExit: () => void;
}

// Resolves localized title and description keys across active-work-only, unsaved-only, and combined exit prompts.
function resolveExitDialogCopyKeys(params: {
  exitSettling: boolean;
  mode: ExitContinuationMode;
}): { titleKey: TranslationKey; descriptionKey: TranslationKey } {
  if (params.exitSettling) {
    return {
      titleKey: "exit.settlingTitle",
      descriptionKey: "exit.settlingDescription",
    };
  }
  if (params.mode === "unsaved_only") {
    return {
      titleKey: "exit.unsavedOnlyTitle",
      descriptionKey: "exit.unsavedOnlyDescription",
    };
  }
  if (params.mode === "combined") {
    return {
      titleKey: "exit.unsavedWithWorkTitle",
      descriptionKey: "exit.unsavedWithWorkDescription",
    };
  }
  return {
    titleKey: "exit.confirmTitle",
    descriptionKey: "exit.confirmDescription",
  };
}

// Renders either the 3-way unsaved-buffer action bar or the 2-way active-work exit footer.
function ExitConfirmDialogFooter({
  hasUnsavedFiles,
  exitSettling,
  exitSaving,
  onCancelExit,
  onConfirmExit,
  onSaveAllAndExit,
  onDiscardUnsavedAndExit,
}: {
  hasUnsavedFiles: boolean;
  exitSettling: boolean;
  exitSaving: boolean;
  onCancelExit: () => void;
  onConfirmExit: () => void;
  onSaveAllAndExit: () => void;
  onDiscardUnsavedAndExit: () => void;
}) {
  const { t } = useTranslation();
  const busy = exitSettling || exitSaving;

  if (hasUnsavedFiles) {
    return (
      <>
        <Button
          type="button"
          variant="outline"
          data-testid="exit-unsaved-return-button"
          disabled={busy}
          onClick={onCancelExit}
        >
          {t("exit.unsavedReturnAction")}
        </Button>
        <Button
          type="button"
          variant="destructive-outline"
          data-testid="exit-unsaved-discard-button"
          disabled={busy}
          onClick={onDiscardUnsavedAndExit}
        >
          {t("exit.unsavedDiscardAndExitAction")}
        </Button>
        <Button
          type="button"
          variant="default"
          data-testid="exit-unsaved-save-button"
          disabled={busy}
          onClick={onSaveAllAndExit}
        >
          {exitSettling ? (
            <>
              <Spinner className="size-3.5" />
              <span>{t("exit.settlingButton")}</span>
            </>
          ) : exitSaving ? (
            <>
              <Spinner className="size-3.5" />
              <span>{t("exit.unsavedSavingButton")}</span>
            </>
          ) : (
            <>
              <Save data-icon="inline-start" />
              <span>{t("exit.unsavedSaveAndExitAction")}</span>
            </>
          )}
        </Button>
      </>
    );
  }

  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={busy}
        onClick={onCancelExit}
      >
        {t("exit.stayAction")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        disabled={busy}
        onClick={onConfirmExit}
      >
        {exitSettling ? (
          <>
            <Spinner className="size-3.5" />
            <span>{t("exit.settlingButton")}</span>
          </>
        ) : (
          <span>{t("exit.confirmAction")}</span>
        )}
      </Button>
    </>
  );
}

// Pure dialog content tree shared between static-markup tests and the mounted exit confirmation modal.
export function ExitConfirmDialogBody({
  exitPrompt,
  exitSettling,
  exitSaving,
  onCancelExit,
  onConfirmExit,
  onSaveAllAndExit,
  onDiscardUnsavedAndExit,
}: ExitConfirmDialogBodyProps) {
  const { t } = useTranslation();
  const activeTurns = exitPrompt?.activeTurns ?? [];
  const pendingInteractions = exitPrompt?.pendingInteractions ?? [];
  const activeWorktreeCreations = exitPrompt?.activeWorktreeCreations ?? [];
  const activeCheckpointRestores = exitPrompt?.activeCheckpointRestores ?? [];
  const activeGitDeliveries = exitPrompt?.activeGitDeliveries ?? [];
  const activeCompactions = exitPrompt?.activeCompactions ?? [];
  const activeTerminals = exitPrompt?.activeTerminals ?? [];
  const activeLocalGitWrites = exitPrompt?.activeLocalGitWrites ?? [];
  const activeMcpToolCalls = exitPrompt?.activeMcpToolCalls ?? [];
  const activeInstallerTasks = exitPrompt?.activeInstallerTasks ?? [];
  const unsavedFiles = exitPrompt?.unsavedFiles ?? [];
  const mode = classifyExitContinuationMode(exitPrompt);
  const hasUnsavedFiles = mode === "unsaved_only" || mode === "combined";
  const busy = exitSettling || exitSaving;

  const { titleKey, descriptionKey } = resolveExitDialogCopyKeys({
    exitSettling,
    mode,
  });

  return (
    <ConfirmDialogBody
      tone="warning"
      busy={busy}
      title={t(titleKey)}
      description={t(descriptionKey)}
      footer={
        <ExitConfirmDialogFooter
          hasUnsavedFiles={hasUnsavedFiles}
          exitSettling={exitSettling}
          exitSaving={exitSaving}
          onCancelExit={onCancelExit}
          onConfirmExit={onConfirmExit}
          onSaveAllAndExit={onSaveAllAndExit}
          onDiscardUnsavedAndExit={onDiscardUnsavedAndExit}
        />
      }
    >
      {!exitSettling && (
        <div className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1">
          <ExitPendingWorkSummary
            activeTurns={activeTurns}
            pendingInteractions={pendingInteractions}
            activeWorktreeCreations={activeWorktreeCreations}
            activeCheckpointRestores={activeCheckpointRestores}
            activeGitDeliveries={activeGitDeliveries}
            activeCompactions={activeCompactions}
            activeTerminals={activeTerminals}
            activeLocalGitWrites={activeLocalGitWrites}
            activeMcpToolCalls={activeMcpToolCalls}
            activeInstallerTasks={activeInstallerTasks}
            unsavedFiles={unsavedFiles}
          />
        </div>
      )}
    </ConfirmDialogBody>
  );
}

// Modal guard presented before quitting while turns, approvals, or unsaved editor buffers remain open.
export function ExitConfirmDialog() {
  const { t } = useTranslation();
  const exitPrompt = useLifecycleStore((state) => state.exitPrompt);
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const exitSaving = useLifecycleStore((state) => state.exitSaving);
  const cancelExit = useLifecycleStore((state) => state.cancelExit);
  const confirmExit = useLifecycleStore((state) => state.confirmExit);
  const saveAllAndExit = useLifecycleStore((state) => state.saveAllAndExit);
  const discardUnsavedAndExit = useLifecycleStore(
    (state) => state.discardUnsavedAndExit,
  );

  const open = exitPrompt !== null;
  const locked = exitSettling || exitSaving;
  const activeTurns = exitPrompt?.activeTurns ?? [];
  const pendingInteractions = exitPrompt?.pendingInteractions ?? [];
  const activeWorktreeCreations = exitPrompt?.activeWorktreeCreations ?? [];
  const activeCheckpointRestores = exitPrompt?.activeCheckpointRestores ?? [];
  const activeGitDeliveries = exitPrompt?.activeGitDeliveries ?? [];
  const activeCompactions = exitPrompt?.activeCompactions ?? [];
  const activeTerminals = exitPrompt?.activeTerminals ?? [];
  const activeLocalGitWrites = exitPrompt?.activeLocalGitWrites ?? [];
  const activeMcpToolCalls = exitPrompt?.activeMcpToolCalls ?? [];
  const activeInstallerTasks = exitPrompt?.activeInstallerTasks ?? [];
  const unsavedFiles = exitPrompt?.unsavedFiles ?? [];
  const mode = classifyExitContinuationMode(exitPrompt);
  const hasUnsavedFiles = mode === "unsaved_only" || mode === "combined";
  const { titleKey, descriptionKey } = resolveExitDialogCopyKeys({
    exitSettling,
    mode,
  });

  // Prevents dismissing the dialog while sequential file saving or bounded shutdown is actively running.
  const handleOpenChange = (nextOpen: boolean) => {
    if (!nextOpen && !locked) {
      void cancelExit();
    }
  };

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={handleOpenChange}
      locked={locked}
      tone="warning"
      busy={locked}
      title={t(titleKey)}
      description={t(descriptionKey)}
      footer={
        <ExitConfirmDialogFooter
          hasUnsavedFiles={hasUnsavedFiles}
          exitSettling={exitSettling}
          exitSaving={exitSaving}
          onCancelExit={() => void cancelExit()}
          onConfirmExit={() => void confirmExit()}
          onSaveAllAndExit={() => void saveAllAndExit()}
          onDiscardUnsavedAndExit={() => void discardUnsavedAndExit()}
        />
      }
    >
      {!exitSettling && (
        <div className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1">
          <ExitPendingWorkSummary
            activeTurns={activeTurns}
            pendingInteractions={pendingInteractions}
            activeWorktreeCreations={activeWorktreeCreations}
            activeCheckpointRestores={activeCheckpointRestores}
            activeGitDeliveries={activeGitDeliveries}
            activeCompactions={activeCompactions}
            activeTerminals={activeTerminals}
            activeLocalGitWrites={activeLocalGitWrites}
            activeMcpToolCalls={activeMcpToolCalls}
            activeInstallerTasks={activeInstallerTasks}
            unsavedFiles={unsavedFiles}
          />
        </div>
      )}
    </ConfirmDialog>
  );
}
