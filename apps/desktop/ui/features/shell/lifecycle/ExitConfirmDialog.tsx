/** Single desktop exit confirmation for active work and bounded native shutdown settlement. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog, ConfirmDialogBody } from "@/components/ConfirmDialog";
import { Spinner } from "@/components/ui/spinner";
import { ExitPendingWorkSummary } from "./ExitPendingWorkSummary";
import { useLifecycleStore } from "./lifecycleStore";

export interface ExitConfirmDialogBodyProps {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  onCancelExit: () => void;
  onConfirmExit: () => void;
}

// Renders stay and quit actions, locking both during native settlement.
function ExitFooter({
  exitSettling,
  onCancelExit,
  onConfirmExit,
}: Omit<ExitConfirmDialogBodyProps, "exitPrompt">) {
  const { t } = useTranslation();
  return (
    <>
      <Button
        type="button"
        variant="outline"
        disabled={exitSettling}
        onClick={onCancelExit}
      >
        {t("exit.stayAction")}
      </Button>
      <Button
        type="button"
        variant="destructive"
        disabled={exitSettling}
        onClick={onConfirmExit}
      >
        {exitSettling ? (
          <>
            <Spinner />
            <span>{t("exit.settlingButton")}</span>
          </>
        ) : (
          t("exit.confirmAction")
        )}
      </Button>
    </>
  );
}

// Renders the host's complete active-work summary before settlement starts.
function ExitWork({
  summary,
  settling,
}: {
  summary: RuntimeExitSummary | null;
  settling: boolean;
}) {
  return summary && !settling ? (
    <div className="flex max-h-64 flex-col gap-3 overflow-y-auto py-1">
      <ExitPendingWorkSummary {...summary} />
    </div>
  ) : null;
}

// Provides reusable exit-dialog content at the component seam.
export function ExitConfirmDialogBody(props: ExitConfirmDialogBodyProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDialogBody
      tone="warning"
      busy={props.exitSettling}
      title={t(props.exitSettling ? "exit.settlingTitle" : "exit.confirmTitle")}
      description={t(
        props.exitSettling
          ? "exit.settlingDescription"
          : "exit.confirmDescription",
      )}
      footer={<ExitFooter {...props} />}
    >
      <ExitWork summary={props.exitPrompt} settling={props.exitSettling} />
    </ConfirmDialogBody>
  );
}

// Mounts the single exit modal and prevents dismissal during native shutdown.
export function ExitConfirmDialog() {
  const { t } = useTranslation();
  const exitPrompt = useLifecycleStore((state) => state.exitPrompt);
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const cancelExit = useLifecycleStore((state) => state.cancelExit);
  const confirmExit = useLifecycleStore((state) => state.confirmExit);
  return (
    <ConfirmDialog
      open={exitPrompt !== null}
      onOpenChange={(open) => {
        if (!open && !exitSettling) void cancelExit();
      }}
      locked={exitSettling}
      tone="warning"
      busy={exitSettling}
      title={t(exitSettling ? "exit.settlingTitle" : "exit.confirmTitle")}
      description={t(
        exitSettling ? "exit.settlingDescription" : "exit.confirmDescription",
      )}
      footer={
        <ExitFooter
          exitSettling={exitSettling}
          onCancelExit={() => void cancelExit()}
          onConfirmExit={() => void confirmExit()}
        />
      }
    >
      <ExitWork summary={exitPrompt} settling={exitSettling} />
    </ConfirmDialog>
  );
}
