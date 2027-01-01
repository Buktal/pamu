/**
 * Stateful Settings -> Extensions -> External MCP container wiring IPC CRUD, one-click native MCP
 * import, probing, per-item enable/disable overrides, and live snapshot refresh.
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
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneExternalMcpServer,
  createExternalMcpServer,
  deleteExternalMcpServer,
  importNativeMcpServer,
  listExternalMcpServers,
  probeExternalMcp,
  setWorkspaceExtensionOverride,
  updateExternalMcpServer,
} from "@/agent/extensions";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useExtensionsScope } from "@/features/extensions/useWorkspaceExtensions";
import { extractErrorMessage } from "@/i18n";
import {
  appToast,
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
} from "@/state";
import { ExternalMcpFormDialog } from "./ExternalMcpFormDialog";
import type { ExternalMcpBatchCreateResult } from "./ExternalMcpJsonPasteFields";
import { ExternalMcpSectionBody } from "./ExternalMcpSectionBody";
import { runMcpBusyMutation } from "./mcpHelpers";
import { NativeMcpImportDialog } from "./NativeMcpImportDialog";

// Resolves the workspace override item key for a workspace-declared MCP server.
function resolveWorkspaceMcpItemKey(server: McpServerState): string {
  return server.id.startsWith("workspace:")
    ? server.id.slice("workspace:".length)
    : server.name;
}

// Emits the localized completion toast matching the outcome of a native MCP import.
function notifyMcpImportOutcome(
  result: Awaited<ReturnType<typeof importNativeMcpServer>>,
  t: TFunction,
): void {
  if (result.redactedFieldsRemaining.length > 0) {
    appToast.info(
      t("extensions.mcp.importRedactedReminderNotice", {
        name: result.server.name,
      }),
    );
  } else if (result.overwrittenExisting) {
    appToast.success(
      t("extensions.mcp.importOverwrittenNotice", {
        name: result.server.name,
      }),
    );
  } else {
    appToast.success(
      t("extensions.mcp.importSuccessNotice", {
        name: result.server.name,
      }),
    );
  }
}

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
  embedded?: boolean;
  searchQuery?: string;
}

// Stateful container wiring IPC CRUD, native import, probing, overrides, and live refresh.
export function ExternalMcpSection({
  providerCapabilitiesByInstance,
  embedded = false,
  searchQuery,
}: ExternalMcpSectionProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const {
    workspaces,
    validWorkspaceId,
    setSelectedWorkspaceId,
    providerInstances,
    defaultProviderId,
    effectiveProviderId,
    setSelectedProviderId,
    snapshot,
    isFetching,
    refresh,
  } = useExtensionsScope();

  const userConfigsQuery = useQuery({
    queryKey: EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
    queryFn: () => listExternalMcpServers(),
  });

  const [formOpen, setFormOpen] = useState(false);
  const [editingConfig, setEditingConfig] =
    useState<ExternalMcpServerConfig | null>(null);
  const [deletingServer, setDeletingServer] = useState<McpServerState | null>(
    null,
  );
  const [importingServer, setImportingServer] = useState<McpServerState | null>(
    null,
  );
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
      }),
      queryClient.invalidateQueries({
        queryKey: WORKSPACE_EXTENSIONS_QUERY_PREFIX,
      }),
    ]);
    await refresh();
  };

  const handleOpenEdit = (server: McpServerState) => {
    const found =
      userConfigsQuery.data?.find((cfg) => cfg.id === server.id) ?? null;
    if (!found) {
      appToast.errorKey("errors.loadSettingsFailed");
      return;
    }
    setEditingConfig(found);
    setFormOpen(true);
  };

  // Runs an MCP mutation under shared busy state and surfaces toast errors on failure.
  const runBusyMutation = async (
    operation: () => Promise<void>,
  ): Promise<void> => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await runMcpBusyMutation(setBusy, operation);
    } finally {
      busyRef.current = false;
    }
  };

  const handleCreate = (input: CreateExternalMcpServerInput) =>
    runBusyMutation(async () => {
      await createExternalMcpServer(input);
      setFormOpen(false);
      await invalidateAll();
    });

  const handleCreateBatch = async (
    inputs: CreateExternalMcpServerInput[],
  ): Promise<ExternalMcpBatchCreateResult> => {
    if (busyRef.current) {
      return { status: "busy" };
    }
    busyRef.current = true;
    const createdNames: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    setBusy(true);
    try {
      for (const input of inputs) {
        try {
          await createExternalMcpServer(input);
          createdNames.push(input.name);
        } catch (error) {
          failed.push({
            name: input.name,
            error: extractErrorMessage(error) ?? String(error),
          });
        }
      }
      if (failed.length === 0) {
        setFormOpen(false);
      }
      return { status: "completed", createdNames, failed };
    } finally {
      try {
        if (createdNames.length > 0) {
          try {
            await invalidateAll();
          } catch (error) {
            appToast.errorFromUnknown(error, "errors.refreshExtensionsFailed");
          }
        }
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const handleUpdate = (input: UpdateExternalMcpServerInput) =>
    runBusyMutation(async () => {
      await updateExternalMcpServer(input);
      setFormOpen(false);
      setEditingConfig(null);
      await invalidateAll();
    });

  const handleClone = (server: McpServerState) =>
    runBusyMutation(async () => {
      await cloneExternalMcpServer({ serverId: server.id });
      await invalidateAll();
    });

  const handleConfirmDelete = async () => {
    if (!deletingServer) return;
    await runBusyMutation(async () => {
      await deleteExternalMcpServer(deletingServer.id);
      setDeletingServer(null);
      await invalidateAll();
    });
  };

  const handleConfirmImport = (request: ImportNativeMcpServerRequest) =>
    runBusyMutation(async () => {
      const result = await importNativeMcpServer({
        ...request,
        providerInstanceId:
          request.providerInstanceId ?? effectiveProviderId ?? null,
      });
      setImportingServer(null);
      await invalidateAll();
      notifyMcpImportOutcome(result, t);
    });

  const handleToggle = (server: McpServerState, nextEnabled: boolean) =>
    runBusyMutation(async () => {
      if (server.source === "user_pamu") {
        if (validWorkspaceId !== null) {
          await setWorkspaceExtensionOverride({
            workspaceId: validWorkspaceId,
            extensionKind: "mcp_server",
            extensionKey: server.id,
            isEnabled: nextEnabled,
          });
        } else {
          await updateExternalMcpServer({
            id: server.id,
            enabled: nextEnabled,
          });
        }
      } else if (
        server.source === "workspace_declaration" &&
        validWorkspaceId
      ) {
        await setWorkspaceExtensionOverride({
          workspaceId: validWorkspaceId,
          extensionKind: "mcp_server",
          extensionKey: resolveWorkspaceMcpItemKey(server),
          isEnabled: nextEnabled,
        });
      }
      await invalidateAll();
    });

  const handleProbe = async (server: McpServerState) => {
    setProbingIds((prev) => new Set(prev).add(server.id));
    try {
      await probeExternalMcp({
        serverId: server.id,
        workspaceId: validWorkspaceId,
        worktreePath: null,
      });
      await refresh();
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    } finally {
      setProbingIds((prev) => {
        const next = new Set(prev);
        next.delete(server.id);
        return next;
      });
    }
  };

  return (
    <>
      <ExternalMcpSectionBody
        workspaces={workspaces}
        selectedWorkspaceId={validWorkspaceId}
        onSelectWorkspace={setSelectedWorkspaceId}
        providerInstances={providerInstances}
        selectedProviderInstanceId={effectiveProviderId}
        defaultProviderInstanceId={defaultProviderId}
        onSelectProviderInstance={setSelectedProviderId}
        externalMcpSupported={
          providerCapabilitiesByInstance?.[effectiveProviderId]?.externalMcp
        }
        userConfigs={userConfigsQuery.data}
        snapshot={snapshot}
        isFetching={isFetching}
        probingServerIds={probingIds}
        busy={busy}
        onRefresh={() => {
          void invalidateAll().catch((error) => {
            appToast.errorFromUnknown(error, "errors.refreshExtensionsFailed");
          });
        }}
        onAddServer={() => {
          setEditingConfig(null);
          setFormOpen(true);
        }}
        onEditServer={handleOpenEdit}
        onCloneServer={(srv) => void handleClone(srv)}
        onDeleteServer={setDeletingServer}
        onToggleServer={(srv, next) => void handleToggle(srv, next)}
        onProbeServer={(srv) => void handleProbe(srv)}
        onImportNativeServer={setImportingServer}
        embedded={embedded}
        searchQuery={searchQuery}
      />

      <ExternalMcpDialogs
        formOpen={formOpen}
        editingConfig={editingConfig}
        importingServer={importingServer}
        deletingServer={deletingServer}
        userServers={userConfigsQuery.data ?? []}
        snapshot={snapshot}
        busy={busy}
        onSubmitCreate={handleCreate}
        onSubmitCreateBatch={handleCreateBatch}
        onSubmitUpdate={handleUpdate}
        onCloseForm={() => {
          setFormOpen(false);
          setEditingConfig(null);
        }}
        onSubmitImport={handleConfirmImport}
        onCloseImport={() => setImportingServer(null)}
        onConfirmDelete={() => void handleConfirmDelete()}
        onCloseDelete={() => setDeletingServer(null)}
      />
    </>
  );
}
