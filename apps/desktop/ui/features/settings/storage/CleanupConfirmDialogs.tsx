/**
 * Confirmation dialog compositions for Settings > Data & backup cleanup, reset, and restore flows.
 * Pairs a single borderless recessed impact summary (cleared vs retained) with inline safeguards.
 */
import type { RuntimeExitSummary } from "@pamu/contracts";
import { Check, Minus } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { TaskWorkSummary } from "@/components/task-confirmation";

// Renders a flat hairline-divided impact summary contrasting cleared/deleted vs retained items directly on the modal surface.
export function CleanupImpactSummary({
  testId,
  removedLabel,
  removedItems,
  retainedLabel,
  retainedItems,
}: {
  testId: string;
  removedLabel: string;
  removedItems: string;
  retainedLabel: string;
  retainedItems: string;
}) {
  return (
    <dl
      data-testid={testId}
      className="grid grid-cols-1 divide-y divide-border-subtle border-y border-border-subtle sm:grid-cols-[max-content_minmax(0,1fr)] sm:gap-x-3"
    >
      <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="flex items-center gap-1.5 whitespace-nowrap font-medium text-foreground">
          <Minus
            aria-hidden="true"
            className="size-3.5 shrink-0 text-destructive-surface-foreground"
          />
          <span>{removedLabel}</span>
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-foreground">
          {removedItems}
        </dd>
      </div>
      <div className="grid grid-cols-1 gap-1 py-2 text-sm sm:col-span-2 sm:grid-cols-subgrid sm:items-baseline sm:gap-y-1">
        <dt className="flex items-center gap-1.5 whitespace-nowrap font-medium text-muted-foreground">
          <Check
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground"
          />
          <span>{retainedLabel}</span>
        </dt>
        <dd className="m-0 min-w-0 text-pretty text-muted-foreground">
          {retainedItems}
        </dd>
      </div>
    </dl>
  );
}

// Renders an inline destructive acknowledgement checkbox directly on the modal surface.
export function DestructiveAckCheckbox({
  id,
  testId,
  checked,
  disabled,
  label,
  onCheckedChange,
}: {
  id: string;
  testId: string;
  checked: boolean;
  disabled: boolean;
  label: string;
  onCheckedChange: (checked: boolean) => void;
}) {
  return (
    <label
      htmlFor={id}
      className="flex cursor-pointer items-start gap-2.5 pt-0.5 text-sm text-foreground select-none"
    >
      <AppCheckbox
        id={id}
        checked={checked}
        disabled={disabled}
        data-testid={testId}
        onCheckedChange={(value) => onCheckedChange(Boolean(value))}
        className="mt-0.5 data-checked:border-destructive-solid data-checked:bg-destructive-solid"
      />
      <span>{label}</span>
    </label>
  );
}

// Renders the modal body details (error, snapshot path or impact summary, active tasks, and reset checkbox).
export function DataStorageShutdownConfirmContent({
  kind,
  snapshotPath,
  summary,
  errorText,
  ackChecked,
  busy,
  onAckCheckedChange,
}: {
  kind: "restore" | "reset";
  snapshotPath?: string;
  summary?: RuntimeExitSummary | null;
  errorText: string | null;
  ackChecked: boolean;
  busy: boolean;
  onAckCheckedChange: (checked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-3">
      {errorText && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}
      {kind === "restore" && snapshotPath && (
        <div
          data-testid="restore-snapshot-path"
          className="max-h-24 overflow-auto rounded-lg bg-surface-recessed px-3.5 py-2.5 font-mono text-sm break-words [overflow-wrap:anywhere] text-foreground select-all"
        >
          {snapshotPath}
        </div>
      )}
      {kind === "reset" && (
        <CleanupImpactSummary
          testId="reset-local-data-impact-summary"
          removedLabel={t("dataStorage.impactDeletedLabel")}
          removedItems={t("dataStorage.resetImpactRemoved")}
          retainedLabel={t("dataStorage.impactRetainedLabel")}
          retainedItems={t("dataStorage.resetImpactRetained")}
        />
      )}
      {summary && <TaskWorkSummary summary={summary} scrollable={false} />}
      {kind === "reset" && (
        <DestructiveAckCheckbox
          id="ack-reset-local-data"
          testId="ack-reset-local-data-checkbox"
          checked={ackChecked}
          disabled={busy}
          label={t("dataStorage.ackResetLocalData")}
          onCheckedChange={onAckCheckedChange}
        />
      )}
    </div>
  );
}

// Renders a destructive ConfirmDialog with action-specific icon, busy spinner, and inline error banner.
export function DestructiveConfirmDialog({
  open,
  busy,
  icon,
  title,
  description,
  contentTestId,
  cancelLabel,
  confirmLabel,
  confirmTestId,
  confirmDisabled = false,
  errorText,
  onCancel,
  onConfirm,
  children,
}: {
  open: boolean;
  busy: boolean;
  icon: ReactNode;
  title: string;
  description: string;
  contentTestId: string;
  cancelLabel: string;
  confirmLabel: string;
  confirmTestId: string;
  confirmDisabled?: boolean;
  errorText: string | null;
  onCancel: () => void;
  onConfirm: () => void;
  children?: ReactNode;
}) {
  const bodyContent =
    errorText || children ? (
      <div className="flex flex-col gap-3">
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        {children}
      </div>
    ) : undefined;

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
      locked={busy}
      busy={busy}
      tone="destructive"
      icon={icon}
      closeLabel={cancelLabel}
      contentTestId={contentTestId}
      title={title}
      description={description}
      footer={
        <>
          <Button
            size="default"
            variant="outline"
            disabled={busy}
            onClick={onCancel}
          >
            {cancelLabel}
          </Button>
          <Button
            size="default"
            variant="destructive"
            disabled={busy || confirmDisabled}
            data-testid={confirmTestId}
            onClick={onConfirm}
          >
            {busy && <AppSpinner data-icon="inline-start" />}
            <span>{confirmLabel}</span>
          </Button>
        </>
      }
    >
      {bodyContent}
    </ConfirmDialog>
  );
}
