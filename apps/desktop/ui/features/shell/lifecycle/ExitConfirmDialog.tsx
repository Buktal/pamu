/** Connects desktop exit state to the shared task confirmation. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import {
  TaskConfirmationBody,
  type TaskConfirmationBodyProps,
  TaskConfirmationDialog,
} from "@/components/task-confirmation";
import { useLifecycleStore } from "./lifecycleStore";

export interface ExitConfirmDialogBodyProps {
  exitPrompt: RuntimeExitSummary | null;
  exitSettling: boolean;
  onCancelExit: () => void;
  onConfirmExit: () => void;
}

// Derives exit-specific copy and keeps the stale task snapshot hidden during settlement.
function confirmationProps(
  props: ExitConfirmDialogBodyProps,
  t: TFunction,
): TaskConfirmationBodyProps {
  return {
    summary: props.exitSettling ? null : props.exitPrompt,
    busy: props.exitSettling,
    tone: "warning",
    title: t(props.exitSettling ? "exit.settlingTitle" : "exit.confirmTitle"),
    description: t(
      props.exitSettling
        ? "exit.settlingDescription"
        : "exit.confirmDescription",
    ),
    cancelLabel: t("exit.stayAction"),
    confirmLabel: t("exit.confirmAction"),
    busyLabel: t("exit.settlingButton"),
    onCancel: props.onCancelExit,
    onConfirm: props.onConfirmExit,
  };
}

// Renders the exit content through the shared task confirmation composition.
export function ExitConfirmDialogBody(props: ExitConfirmDialogBodyProps) {
  const { t } = useTranslation();
  return <TaskConfirmationBody {...confirmationProps(props, t)} />;
}

// Mounts the canonical task modal for the host's exit request.
export function ExitConfirmDialog() {
  const { t } = useTranslation();
  const exitPrompt = useLifecycleStore((state) => state.exitPrompt);
  const exitSettling = useLifecycleStore((state) => state.exitSettling);
  const cancelExit = useLifecycleStore((state) => state.cancelExit);
  const confirmExit = useLifecycleStore((state) => state.confirmExit);
  return (
    <TaskConfirmationDialog
      open={exitPrompt !== null}
      {...confirmationProps(
        {
          exitPrompt,
          exitSettling,
          onCancelExit: () => void cancelExit(),
          onConfirmExit: () => void confirmExit(),
        },
        t,
      )}
    />
  );
}
