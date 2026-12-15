/** Presents snapshot export, confirmed restore, credential vault reset, and owned local-history reset. */
import { Download, KeyRound, RotateCcw, Upload } from "lucide-react";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { StatusAlert } from "@/components/StatusAlert";
import { TaskConfirmationDialog } from "@/components/task-confirmation";
import { extractErrorMessage } from "@/i18n";
import { formatByteSize } from "@/lib/format";
import { useSettingsStore } from "@/state";
import {
  createDataStorageStore,
  type DataStorageNotice,
  type DataStorageState,
} from "./dataStorageStore";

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
        <h2 className="text-base font-medium text-foreground">{title}</h2>
        <p className="text-sm text-muted-foreground">{description}</p>
      </div>
      {children}
    </div>
  );
}

// Renders the localized success StatusAlert for a completed data or credential vault action.
function DataStorageNoticeAlert({ notice }: { notice: DataStorageNotice }) {
  const { t } = useTranslation();
  const title =
    notice.kind === "restarting"
      ? t("dataStorage.restarting")
      : notice.kind === "exported"
        ? t("dataStorage.exported", {
            size: formatByteSize(notice.bytesWritten),
          })
        : notice.clearedSecretRefs > 0
          ? t("dataStorage.credentialsResetCleared", {
              count: notice.clearedSecretRefs,
            })
          : t("dataStorage.credentialsResetDone");
  return <StatusAlert tone="success" role="status" title={title} />;
}

// Renders the four native data & credential vault actions with their page-owned admission state.
function DataStorageActions({ state }: { state: DataStorageState }) {
  const { t } = useTranslation();
  return (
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
        title={t("dataStorage.resetCredentialsTitle")}
        description={t("dataStorage.resetCredentialsDescription")}
      >
        <Button
          size="sm"
          variant="outline"
          disabled={state.busy}
          data-testid="reset-credentials-vault-button"
          onClick={() => state.prepareResetCredentials()}
        >
          <KeyRound data-icon="inline-start" />
          {t("dataStorage.resetCredentialsAction")}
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
  );
}

// Mounts the minimal data settings page and confirmation modals for restore, credential reset, or history reset.
export function DataStorageSection() {
  const { t } = useTranslation();
  const [store] = useState(() =>
    createDataStorageStore({
      onCredentialsReset: () => useSettingsStore.getState().reloadSettings(),
    }),
  );
  const state = useStore(store);
  const shutdownPending =
    state.pending?.kind === "restore" || state.pending?.kind === "reset"
      ? state.pending
      : null;
  const resetting = shutdownPending?.kind === "reset";
  const resettingCredentials = state.pending?.kind === "reset_credentials";
  const errorText =
    state.error === null ? null : extractErrorMessage(state.error);

  return (
    <div data-testid="data-storage-section" className="flex flex-col gap-6">
      <div className="flex flex-col gap-1.5">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          {t("dataStorage.pageTitle")}
        </h1>
        <p className="text-sm text-muted-foreground">
          {t("dataStorage.pageDescription")}
        </p>
      </div>

      {state.notice && <DataStorageNoticeAlert notice={state.notice} />}
      {errorText && state.pending === null && (
        <StatusAlert tone="destructive" role="alert" title={errorText} />
      )}

      <DataStorageActions state={state} />

      <TaskConfirmationDialog
        open={shutdownPending !== null}
        onCancel={state.cancel}
        onConfirm={() => void state.confirm()}
        summary={shutdownPending?.summary ?? null}
        busy={state.busy}
        cancelLabel={t("dataStorage.cancel")}
        confirmLabel={t(
          resetting
            ? "dataStorage.confirmResetAction"
            : "dataStorage.confirmRestoreAction",
        )}
        confirmVariant={resetting ? "destructive" : "default"}
        tone={resetting ? "destructive" : "warning"}
        title={t(
          resetting ? "dataStorage.confirmReset" : "dataStorage.confirmRestore",
        )}
        description={t(
          resetting ? "dataStorage.resetWarning" : "dataStorage.restoreWarning",
        )}
      >
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
        {shutdownPending?.kind === "restore" && (
          <p className="break-all font-mono text-xs text-muted-foreground">
            {shutdownPending.snapshotPath}
          </p>
        )}
      </TaskConfirmationDialog>

      <ConfirmDialog
        open={resettingCredentials}
        onOpenChange={(open) => {
          if (!open) state.cancel();
        }}
        locked={state.busy}
        busy={state.busy}
        tone="destructive"
        closeLabel={t("dataStorage.cancel")}
        contentTestId="reset-credentials-confirm-dialog"
        title={t("dataStorage.confirmResetCredentials")}
        description={t("dataStorage.resetCredentialsWarning")}
        footer={
          <>
            <Button
              size="sm"
              variant="outline"
              disabled={state.busy}
              onClick={state.cancel}
            >
              {t("dataStorage.cancel")}
            </Button>
            <Button
              size="sm"
              variant="destructive"
              disabled={state.busy}
              data-testid="confirm-reset-credentials-vault-button"
              onClick={() => void state.confirm()}
            >
              {t("dataStorage.confirmResetCredentialsAction")}
            </Button>
          </>
        }
      >
        {errorText && (
          <StatusAlert tone="destructive" role="alert" title={errorText} />
        )}
      </ConfirmDialog>
    </div>
  );
}
