/**
 * Top-of-thread recovery banner rendered when `ThreadSnapshot.interruptedRestore` reports an
 * interrupted checkpoint restore transaction. Shows affected file count and path preview, offers
 * one-click rollback to the hidden `pre-restore` snapshot (with immediate workbench sync) or
 * ConfirmDialog-gated dismissal preserving the current workspace, and surfaces Pamu Error IDs.
 */
import type {
  InterruptedCheckpointRestore,
  RollbackInterruptedRestoreResult,
} from "@pamu/contracts";
import { AlertCircle, AlertTriangle, Check, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { StoreApi } from "zustand";
import {
  dismissInterruptedRestore,
  rollbackInterruptedRestore,
} from "@/agent/client";
import { useThreadInterruptedRestore } from "@/agent/projection";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { Spinner } from "@/components/ui/spinner";
import { useModalScope } from "@/state";
import {
  type CheckpointRestoreDialogState,
  checkpointRestoreDialogStore,
} from "./checkpointRestoreDialogStore";
import {
  formatCheckpointErrorWithId,
  type ParsedCheckpointError,
  parseCheckpointError,
} from "./checkpointRestoreModel";
import { syncWorkbenchAfterCheckpointMutation } from "./checkpointWorkbenchSync";

const MAX_PREVIEW_PATHS = 3;

export interface InterruptedRestoreBannerViewProps {
  restore: InterruptedCheckpointRestore;
  rollingBack: boolean;
  dismissing: boolean;
  error: ParsedCheckpointError | null;
  onRollback: () => void;
  onRequestDismiss: () => void;
}

export interface InterruptedRestoreBannerProps {
  threadId: string;
}

export interface InterruptedRestoreActionDeps {
  dialogStore?: StoreApi<CheckpointRestoreDialogState>;
  rollbackInterruptedRestore?: (params: {
    threadId: string;
    txId: string;
  }) => Promise<RollbackInterruptedRestoreResult>;
  dismissInterruptedRestore?: (params: {
    threadId: string;
    txId: string;
  }) => Promise<void>;
  syncWorkbench?: (params: {
    executionRoot: string;
    affectedPaths: readonly string[];
  }) => Promise<void>;
}

export type InterruptedRestoreActionOutcome<T = void> =
  | { ok: true; value: T }
  | { ok: false; error: ParsedCheckpointError };

// Executes `rollbackInterruptedRestore` under the shared restore lock and immediately syncs workbench stores.
export async function executeInterruptedRestoreRollback(
  restore: InterruptedCheckpointRestore,
  deps: InterruptedRestoreActionDeps = {},
): Promise<InterruptedRestoreActionOutcome<RollbackInterruptedRestoreResult>> {
  const dialogStore = deps.dialogStore ?? checkpointRestoreDialogStore;
  const runRollback =
    deps.rollbackInterruptedRestore ?? rollbackInterruptedRestore;
  const syncWorkbench =
    deps.syncWorkbench ?? syncWorkbenchAfterCheckpointMutation;

  dialogStore.getState().setRestoreInProgress(true, {
    threadId: restore.threadId,
    turnId: restore.targetTurnId,
  });

  try {
    const result = await runRollback({
      threadId: restore.threadId,
      txId: restore.txId,
    });
    const affectedPaths =
      result.restoredPaths.length > 0
        ? result.restoredPaths
        : restore.selectedPaths;
    await syncWorkbench({
      executionRoot: restore.executionRoot,
      affectedPaths,
    });
    return { ok: true, value: result };
  } catch (error) {
    return { ok: false, error: parseCheckpointError(error) };
  } finally {
    dialogStore.getState().setRestoreInProgress(false);
  }
}

// Executes `dismissInterruptedRestore` after explicit user confirmation and parses structured failures.
export async function executeInterruptedRestoreDismiss(
  restore: InterruptedCheckpointRestore,
  deps: Pick<InterruptedRestoreActionDeps, "dismissInterruptedRestore"> = {},
): Promise<InterruptedRestoreActionOutcome<void>> {
  const runDismiss =
    deps.dismissInterruptedRestore ?? dismissInterruptedRestore;
  try {
    await runDismiss({ threadId: restore.threadId, txId: restore.txId });
    return { ok: true, value: undefined };
  } catch (error) {
    return { ok: false, error: parseCheckpointError(error) };
  }
}

// Renders compact monospace path chips plus an overflow count for the interrupted transaction's files.
function InterruptedRestorePathPreview({
  paths,
}: {
  paths: readonly string[];
}) {
  const { t, i18n } = useTranslation();
  const shownPaths = paths.slice(0, MAX_PREVIEW_PATHS);
  const remainingCount = Math.max(0, paths.length - shownPaths.length);
  if (shownPaths.length === 0) return null;

  return (
    <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
      {shownPaths.map((path) => (
        <span
          key={path}
          className="max-w-full truncate rounded-md border border-border-subtle bg-card px-2 py-0.5 font-mono text-ui-xs text-foreground"
        >
          {path}
        </span>
      ))}
      {remainingCount > 0 && (
        <span className="text-ui-xs text-warning-surface-foreground tabular-nums">
          {i18n.language.startsWith("zh")
            ? t("checkpoints.interruptedBannerMoreFiles", {
                count: paths.length,
              })
            : t("checkpoints.interruptedBannerMoreFiles", {
                count: remainingCount,
              })}
        </span>
      )}
    </div>
  );
}

// Renders the rollback and dismiss action buttons for an interrupted restore transaction.
function InterruptedRestoreActions({
  preRestoreRefAvailable,
  rollingBack,
  dismissing,
  onRollback,
  onRequestDismiss,
}: {
  preRestoreRefAvailable: boolean;
  rollingBack: boolean;
  dismissing: boolean;
  onRollback: () => void;
  onRequestDismiss: () => void;
}) {
  const { t } = useTranslation();
  const busy = rollingBack || dismissing;

  return (
    <div className="flex flex-wrap items-center justify-end gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        data-testid="interrupted-restore-dismiss-button"
        disabled={busy}
        onClick={onRequestDismiss}
        className="gap-1.5 bg-card text-foreground"
      >
        {dismissing ? <Spinner className="size-3.5" /> : <Check />}
        <span>
          {dismissing
            ? t("checkpoints.interruptedDismissingAction")
            : t("checkpoints.interruptedDismissAction")}
        </span>
      </Button>
      <Button
        type="button"
        size="sm"
        variant="default"
        data-testid="interrupted-restore-rollback-button"
        disabled={busy || !preRestoreRefAvailable}
        onClick={onRollback}
        className="gap-1.5"
      >
        {rollingBack ? <Spinner className="size-3.5" /> : <RotateCcw />}
        <span>
          {rollingBack
            ? t("checkpoints.interruptedRollingBackAction")
            : t("checkpoints.interruptedRollbackAction")}
        </span>
      </Button>
    </div>
  );
}

// Pure banner view displaying interrupted restore details, path preview, and rollback/dismiss actions.
export function InterruptedRestoreBannerView({
  restore,
  rollingBack,
  dismissing,
  error,
  onRollback,
  onRequestDismiss,
}: InterruptedRestoreBannerViewProps) {
  const { t } = useTranslation();
  const totalCount = restore.selectedPaths.length;
  const description =
    totalCount === 1
      ? t("checkpoints.interruptedBannerDescriptionOne")
      : t("checkpoints.interruptedBannerDescription", { count: totalCount });

  return (
    <div
      data-testid="interrupted-restore-banner"
      className="flex shrink-0 flex-col gap-2 px-6 pt-4"
    >
      <div className="flex flex-col gap-3 rounded-xl border border-warning bg-warning-surface px-4 py-3 text-warning-surface-foreground">
        <div className="flex items-start gap-2.5">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-surface-foreground" />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <h3 className="text-ui-control font-medium text-warning-surface-foreground">
              {t("checkpoints.interruptedBannerTitle")}
            </h3>
            <p className="text-ui-sm text-warning-surface-foreground">
              {description}
            </p>
            <InterruptedRestorePathPreview paths={restore.selectedPaths} />
            {!restore.preRestoreRefAvailable && (
              <p
                data-testid="interrupted-restore-pre-ref-unavailable"
                className="text-ui-xs font-medium text-warning-surface-foreground"
              >
                {t("checkpoints.interruptedBannerPreRestoreUnavailable")}
              </p>
            )}
          </div>
        </div>

        <InterruptedRestoreActions
          preRestoreRefAvailable={restore.preRestoreRefAvailable}
          rollingBack={rollingBack}
          dismissing={dismissing}
          onRollback={onRollback}
          onRequestDismiss={onRequestDismiss}
        />
      </div>

      {error && (
        <div data-testid="interrupted-restore-error">
          <StatusAlert
            tone="destructive"
            icon={<AlertCircle />}
            title={t("checkpoints.interruptedActionErrorTitle")}
            description={formatCheckpointErrorWithId(
              error.message,
              error.errorId
                ? t("checkpoints.restoreErrorIdLabel", {
                    errorId: error.errorId,
                  })
                : null,
            )}
            className="rounded-xl px-4 py-2.5"
          />
        </div>
      )}
    </div>
  );
}

// Confirmation dialog guarding dismissal of an interrupted restore and cleanup of its `pre-restore` snapshot.
function InterruptedRestoreDismissDialog({
  open,
  dismissing,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  dismissing: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!dismissing) onOpenChange(nextOpen);
      }}
      locked={dismissing}
      tone="warning"
      busy={dismissing}
      title={t("checkpoints.interruptedDismissConfirmTitle")}
      description={t("checkpoints.interruptedDismissConfirmDescription")}
      closeLabel={t("checkpoints.restoreCancel")}
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={dismissing}
            onClick={() => onOpenChange(false)}
          >
            {t("checkpoints.restoreCancel")}
          </Button>
          <Button
            type="button"
            variant="destructive"
            size="sm"
            data-testid="interrupted-restore-dismiss-confirm-button"
            disabled={dismissing}
            onClick={onConfirm}
          >
            {dismissing ? (
              <>
                <Spinner className="size-3.5" />
                <span>{t("checkpoints.interruptedDismissingAction")}</span>
              </>
            ) : (
              <span>{t("checkpoints.interruptedDismissConfirmAction")}</span>
            )}
          </Button>
        </>
      }
    />
  );
}

// Store-connected interrupted restore banner mounted at the top of `ThreadView`.
export function InterruptedRestoreBanner({
  threadId,
}: InterruptedRestoreBannerProps) {
  const restore = useThreadInterruptedRestore(threadId);
  const [rollingBack, setRollingBack] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [confirmDismissOpen, setConfirmDismissOpen] = useState(false);
  const [error, setError] = useState<ParsedCheckpointError | null>(null);

  useModalScope("checkpoint-dismiss-interrupted-confirm", confirmDismissOpen);

  const txId = restore?.txId ?? null;
  useEffect(() => {
    if (txId === null || txId.length >= 0) {
      setError(null);
      setConfirmDismissOpen(false);
    }
  }, [txId]);

  const handleRollback = useCallback(async () => {
    if (!restore?.preRestoreRefAvailable || rollingBack || dismissing) {
      return;
    }
    setRollingBack(true);
    setError(null);
    const outcome = await executeInterruptedRestoreRollback(restore);
    setRollingBack(false);
    if (!outcome.ok) {
      setError(outcome.error);
    }
  }, [dismissing, restore, rollingBack]);

  const handleConfirmDismiss = useCallback(async () => {
    if (!restore || rollingBack || dismissing) return;
    setDismissing(true);
    setError(null);
    const outcome = await executeInterruptedRestoreDismiss(restore);
    setDismissing(false);
    setConfirmDismissOpen(false);
    if (!outcome.ok) {
      setError(outcome.error);
    }
  }, [dismissing, restore, rollingBack]);

  if (!restore) return null;

  return (
    <>
      <InterruptedRestoreBannerView
        restore={restore}
        rollingBack={rollingBack}
        dismissing={dismissing}
        error={error}
        onRollback={() => void handleRollback()}
        onRequestDismiss={() => setConfirmDismissOpen(true)}
      />

      <InterruptedRestoreDismissDialog
        open={confirmDismissOpen}
        dismissing={dismissing}
        onOpenChange={setConfirmDismissOpen}
        onConfirm={() => void handleConfirmDismiss()}
      />
    </>
  );
}
