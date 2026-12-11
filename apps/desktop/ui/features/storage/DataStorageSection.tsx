/** Presents snapshot export, confirmed restore, and owned local-history reset. */
import { Download, RotateCcw, Upload } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { ExitPendingWorkSummary } from "@/features/shell/lifecycle";
import { extractErrorMessage } from "@/i18n";
import { formatByteSize } from "@/lib/format";
import { createDataStorageStore } from "./dataStorageStore";

// Renders one compact settings row with its native data action.
function DataActionRow({
  title,
  description,
  children,
}: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-4 p-5">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <h2 className="text-ui-base font-medium text-foreground">{title}</h2>
        <p className="text-ui-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

// Mounts the minimal data settings page and one confirmation for restore or reset.
export function DataStorageSection() {
  const { t } = useTranslation();
  const [store] = useState(createDataStorageStore);
  const state = useStore(store);
  const resetting = state.pending?.kind === "reset";
  const errorText =
    state.error === null ? null : extractErrorMessage(state.error);

  return (
    <div data-testid="data-storage-section" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-ui-xl font-semibold tracking-tight text-foreground">
          {t("dataStorage.pageTitle")}
        </h1>
        <p className="text-ui-sm text-muted-foreground">
          {t("dataStorage.pageDescription")}
        </p>
      </div>

      {state.notice && (
        <StatusAlert
          tone="success"
          role="status"
          title={
            state.notice.kind === "restarting"
              ? t("dataStorage.restarting")
              : t("dataStorage.exported", {
                  size: formatByteSize(state.notice.bytesWritten),
                })
          }
        />
      )}
      {errorText && state.pending === null && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}

      <section className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
        <DataActionRow
          title={t("dataStorage.exportTitle")}
          description={t("dataStorage.exportDescription")}
        >
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            data-testid="export-database-snapshot-button"
            onClick={() => void state.exportSnapshot()}
          >
            <Download data-icon="inline-start" />
            {t("dataStorage.exportAction")}
          </Button>
        </DataActionRow>
        <DataActionRow
          title={t("dataStorage.restoreTitle")}
          description={t("dataStorage.restoreDescription")}
        >
          <Button
            size="sm"
            variant="outline"
            disabled={state.busy}
            data-testid="restore-database-snapshot-button"
            onClick={() => void state.prepareRestore()}
          >
            <Upload data-icon="inline-start" />
            {t("dataStorage.restoreAction")}
          </Button>
        </DataActionRow>
        <DataActionRow
          title={t("dataStorage.resetTitle")}
          description={t("dataStorage.resetDescription")}
        >
          <Button
            size="sm"
            variant="destructive"
            disabled={state.busy}
            data-testid="reset-local-data-button"
            onClick={() => void state.prepareReset()}
          >
            <RotateCcw data-icon="inline-start" />
            {t("dataStorage.resetAction")}
          </Button>
        </DataActionRow>
      </section>

      <ConfirmDialog
        open={state.pending !== null}
        onOpenChange={(open) => {
          if (!open) state.cancel();
        }}
        locked={state.busy}
        busy={state.busy}
        closeLabel={t("dataStorage.cancel")}
        tone={resetting ? "destructive" : "warning"}
        title={t(
          resetting ? "dataStorage.confirmReset" : "dataStorage.confirmRestore",
        )}
        description={t(
          resetting ? "dataStorage.resetWarning" : "dataStorage.restoreWarning",
        )}
        footer={
          <>
            <Button
              variant="outline"
              disabled={state.busy}
              onClick={state.cancel}
            >
              {t("dataStorage.cancel")}
            </Button>
            <Button
              variant={resetting ? "destructive" : "default"}
              disabled={state.busy}
              data-testid="confirm-data-action-button"
              onClick={() => void state.confirm()}
            >
              {t(
                resetting
                  ? "dataStorage.confirmResetAction"
                  : "dataStorage.confirmRestoreAction",
              )}
            </Button>
          </>
        }
      >
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        {state.pending?.kind === "restore" && (
          <p className="break-all font-mono text-ui-xs text-muted-foreground">
            {state.pending.snapshotPath}
          </p>
        )}
        {state.pending && (
          <div className="flex max-h-64 flex-col gap-3 overflow-y-auto">
            <ExitPendingWorkSummary {...state.pending.summary} />
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
