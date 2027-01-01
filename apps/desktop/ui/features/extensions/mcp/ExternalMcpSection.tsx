/**
 * Stateful Settings -> Extensions -> External MCP container wiring IPC CRUD, one-click native MCP
 * import, probing, per-item enable/disable overrides, and OAuth 2.1 actions via
 * `useExternalMcpSectionController`.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  ImportNativeMcpServerRequest,
  McpServerState,
  ProviderCapabilities,
  UpdateExternalMcpServerInput,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { ExternalMcpFormDialog } from "./ExternalMcpFormDialog";
import type { ExternalMcpBatchCreateResult } from "./ExternalMcpJsonPasteFields";
import { ExternalMcpSectionBody } from "./ExternalMcpSectionBody";
import { NativeMcpImportDialog } from "./NativeMcpImportDialog";
import { useExternalMcpSectionController } from "./useExternalMcpSectionController";

interface ExternalMcpDialogsProps {
  formOpen: boolean;
  editingConfig: ExternalMcpServerConfig | null;
  importingServer: McpServerState | null;
  deletingServer: McpServerState | null;
  userServers: readonly ExternalMcpServerConfig[];
  snapshot: WorkspaceExtensionsSnapshot;
  busy: boolean;
  onSubmitCreate: (input: CreateExternalMcpServerInput) => Promise<void>;
  onSubmitCreateBatch: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
  onSubmitUpdate: (input: UpdateExternalMcpServerInput) => Promise<void>;
  onCloseForm: () => void;
  onSubmitImport: (request: ImportNativeMcpServerRequest) => Promise<void>;
  onCloseImport: () => void;
  onConfirmDelete: () => void;
  onCloseDelete: () => void;
}

// Renders the modal dialog suite (create/edit, native import, and delete confirmation).
function ExternalMcpDialogs({
  formOpen,
  editingConfig,
  importingServer,
  deletingServer,
  userServers,
  snapshot,
  busy,
  onSubmitCreate,
  onSubmitCreateBatch,
  onSubmitUpdate,
  onCloseForm,
  onSubmitImport,
  onCloseImport,
  onConfirmDelete,
  onCloseDelete,
}: ExternalMcpDialogsProps) {
  const { t } = useTranslation();

  return (
    <>
      <ExternalMcpFormDialog
        open={formOpen}
        editingConfig={editingConfig}
        submitting={busy}
        onSubmitCreate={onSubmitCreate}
        onSubmitCreateBatch={onSubmitCreateBatch}
        onSubmitUpdate={onSubmitUpdate}
        onClose={onCloseForm}
      />

      <NativeMcpImportDialog
        open={Boolean(importingServer?.nativeImportPreview)}
        preview={importingServer?.nativeImportPreview ?? null}
        existingUserServers={userServers}
        workspaceServers={snapshot.mcpServers.filter(
          (srv) => srv.source === "workspace_declaration",
        )}
        submitting={busy}
        onSubmitImport={onSubmitImport}
        onClose={onCloseImport}
      />

      <ConfirmDialog
        open={Boolean(deletingServer)}
        tone="destructive"
        locked={busy}
        busy={busy}
        closeLabel={t("extensions.mcp.form.cancel")}
        title={t("extensions.mcp.deleteConfirmTitle")}
        description={t("extensions.mcp.deleteConfirmDescription", {
          name: deletingServer?.name ?? "",
        })}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) onCloseDelete();
        }}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={busy}
              onClick={onCloseDelete}
            >
              {t("extensions.mcp.form.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="default"
              disabled={busy}
              onClick={onConfirmDelete}
            >
              {t("extensions.mcp.deleteServer")}
            </Button>
          </>
        }
      />
    </>
  );
}

export interface ExternalMcpSectionProps {
  providerCapabilitiesByInstance?: Readonly<
    Record<string, ProviderCapabilities | undefined>
  >;
}

// Stateful container wiring IPC CRUD, native import, probing, overrides, and live refresh.
export function ExternalMcpSection({
  providerCapabilitiesByInstance,
}: ExternalMcpSectionProps) {
  const controller = useExternalMcpSectionController();
  const { scope } = controller;

  return (
    <>
      <ExternalMcpSectionBody
        workspaces={scope.workspaces}
        selectedWorkspaceId={scope.validWorkspaceId}
        onSelectWorkspace={scope.setSelectedWorkspaceId}
        providerInstances={scope.providerInstances}
        selectedProviderInstanceId={scope.effectiveProviderId}
        defaultProviderInstanceId={scope.defaultProviderId}
        onSelectProviderInstance={scope.setSelectedProviderId}
        externalMcpSupported={
          providerCapabilitiesByInstance?.[scope.effectiveProviderId]
            ?.externalMcp
        }
        userConfigs={controller.userConfigs}
        snapshot={scope.snapshot}
        isFetching={scope.isFetching}
        probingServerIds={controller.probingIds}
        signingInServerIds={controller.signingInIds}
        busy={controller.busy}
        onRefresh={controller.handleRefresh}
        onAddServer={controller.openAddForm}
        onEditServer={controller.handleOpenEdit}
        onCloneServer={(srv) => void controller.handleClone(srv)}
        onDeleteServer={controller.setDeletingServer}
        onToggleServer={(srv, next) => void controller.handleToggle(srv, next)}
        onProbeServer={(srv) => void controller.handleProbe(srv)}
        onImportNativeServer={controller.setImportingServer}
        onOAuthSignIn={(srv) => void controller.handleOAuthSignIn(srv)}
        onOAuthCancelSignIn={(srv) =>
          void controller.handleOAuthCancelSignIn(srv)
        }
        onOAuthSignOut={(srv) => void controller.handleOAuthSignOut(srv)}
      />

      <ExternalMcpDialogs
        formOpen={controller.formOpen}
        editingConfig={controller.editingConfig}
        importingServer={controller.importingServer}
        deletingServer={controller.deletingServer}
        userServers={controller.userConfigs ?? []}
        snapshot={scope.snapshot}
        busy={controller.busy}
        onSubmitCreate={controller.handleCreate}
        onSubmitCreateBatch={controller.handleCreateBatch}
        onSubmitUpdate={controller.handleUpdate}
        onCloseForm={controller.closeForm}
        onSubmitImport={controller.handleConfirmImport}
        onCloseImport={() => controller.setImportingServer(null)}
        onConfirmDelete={() => void controller.handleConfirmDelete()}
        onCloseDelete={() => controller.setDeletingServer(null)}
      />
    </>
  );
}
