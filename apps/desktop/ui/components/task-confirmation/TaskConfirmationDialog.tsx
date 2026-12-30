/** Shared task confirmation, action footer and busy lock for guarded host transitions. */
import type { RuntimeExitSummary } from "@pamu/contracts";
import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/Button";
import {
  ConfirmDialog,
  ConfirmDialogBody,
  type ConfirmDialogBodyProps,
} from "@/components/ConfirmDialog";
import { AppSpinner } from "@/components/Spinner";
import { TaskWorkSummary } from "./TaskWorkSummary";

export interface TaskConfirmationBodyProps
  extends Pick<
    ConfirmDialogBodyProps,
    "title" | "description" | "tone" | "icon" | "children"
  > {
  summary: RuntimeExitSummary | null;
  busy: boolean;
  cancelLabel: string;
  confirmLabel: string;
  busyLabel?: string;
  confirmIcon?: ReactNode;
  confirmVariant?: ComponentProps<typeof Button>["variant"];
  confirmDisabled?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}

// Composes the common summary and locked action footer for both supported dialog contexts.
function content(props: TaskConfirmationBodyProps): ConfirmDialogBodyProps {
  const hasBody = Boolean(props.children) || Boolean(props.summary);
  return {
    title: props.title,
    description: props.description,
    tone: props.tone,
    icon: props.icon,
    busy: props.busy,
    children: hasBody ? (
      <div className="flex flex-col gap-3">
        {props.children}
        {props.summary && <TaskWorkSummary summary={props.summary} />}
      </div>
    ) : undefined,
    footer: (
      <>
        <Button
          type="button"
          variant="outline"
          disabled={props.busy}
          onClick={props.onCancel}
        >
          {props.cancelLabel}
        </Button>
        <Button
          type="button"
          variant={props.confirmVariant ?? "destructive"}
          disabled={props.busy || Boolean(props.confirmDisabled)}
          onClick={props.onConfirm}
          data-testid="confirm-task-action-button"
        >
          {props.busy ? (
            <AppSpinner data-icon="inline-start" />
          ) : (
            props.confirmIcon
          )}
          <span>
            {props.busy
              ? (props.busyLabel ?? props.confirmLabel)
              : props.confirmLabel}
          </span>
        </Button>
      </>
    ),
  };
}

// Renders reusable confirmation content outside an AlertDialog root.
export function TaskConfirmationBody(props: TaskConfirmationBodyProps) {
  return <ConfirmDialogBody {...content(props)} />;
}

// Mounts the canonical AlertDialog and blocks all dismissal while settlement is active.
export function TaskConfirmationDialog(
  props: TaskConfirmationBodyProps & {
    open: boolean;
    contentTestId?: string;
    onDismiss?: () => void;
  },
) {
  return (
    <ConfirmDialog
      {...content(props)}
      open={props.open}
      locked={props.busy}
      closeLabel={props.cancelLabel}
      contentTestId={props.contentTestId}
      onOpenChange={(open) => {
        if (!open) (props.onDismiss ?? props.onCancel)();
      }}
    />
  );
}
