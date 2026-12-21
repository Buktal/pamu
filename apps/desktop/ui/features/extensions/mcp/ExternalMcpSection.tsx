/**
 * Stateful Settings -> Extensions -> External MCP container wiring IPC CRUD, one-click native MCP
 * import, probing, redacted trust review & revocation, and live snapshot refresh.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  ImportNativeMcpServerRequest,
  McpServerState,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cloneExternalMcpServer,
  createExternalMcpServer,
  deleteExternalMcpServer,
  grantWorkspaceExtensionTrust,
  importNativeMcpServer,
  listExternalMcpServers,
  probeExternalMcp,
  revokeWorkspaceExtensionTrust,
  setWorkspaceExtensionOverride,
  updateExternalMcpServer,
} from "@/agent/extensions";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useExtensionsScope } from "@/features/extensions/useWorkspaceExtensions";
import { appToast } from "@/state";
import { ExternalMcpFormDialog } from "./ExternalMcpFormDialog";
import { ExternalMcpSectionBody } from "./ExternalMcpSectionBody";
import { runMcpBusyMutation } from "./mcpHelpers";
import { NativeMcpImportDialog } from "./NativeMcpImportDialog";
import { WorkspaceTrustReviewDialog } from "./WorkspaceTrustReviewDialog";

// Stateful container wiring IPC CRUD, native import, probing, redacted trust review, and live refresh.
export function ExternalMcpSection() {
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
    queryKey: ["external-mcp-user-configs"],
    queryFn: () => listExternalMcpServers(),
  });

  const [formOpen, setFormOpen] = useState(false);
  const [editingConfig, setEditingConfig] =
    useState<ExternalMcpServerConfig | null>(null);
  const [reviewServers, setReviewServers] = useState<McpServerState[] | null>(
    null,
  );
  const [deletingServer, setDeletingServer] = useState<McpServerState | null>(
    null,
  );
  const [importingServer, setImportingServer] = useState<McpServerState | null>(
    null,
  );
  const [probingIds, setProbingIds] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState(false);

  const invalidateAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({
        queryKey: ["external-mcp-user-configs"],
      }),
      queryClient.invalidateQueries({
        queryKey: ["workspace-extensions"],
      }),
    ]);
    await refresh();
  };

  const handleOpenEdit = (server: McpServerState) => {
    const found =
      userConfigsQuery.data?.find((cfg) => cfg.id === server.id) ?? null;
    setEditingConfig(found);
    setFormOpen(true);
  };

  // Runs an MCP mutation under shared busy state and surfaces toast errors on failure.
  const runBusyMutation = async (
    operation: () => Promise<void>,
  ): Promise<void> => {
    await runMcpBusyMutation(setBusy, operation);
  };

  const handleCreate = (input: CreateExternalMcpServerInput) =>
    runBusyMutation(async () => {
      await createExternalMcpServer(input);
      setFormOpen(false);
      await invalidateAll();
    });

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
      const result = await importNativeMcpServer(request);
      setImportingServer(null);
      await invalidateAll();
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
    });

  const handleToggle = (server: McpServerState, nextEnabled: boolean) =>
    runBusyMutation(async () => {
      if (server.source === "user_pamu") {
        await updateExternalMcpServer({
          id: server.id,
          enabled: nextEnabled,
        });
      } else if (
        server.source === "workspace_declaration" &&
        validWorkspaceId
      ) {
        const itemKey = server.id.startsWith("workspace:")
          ? server.id.slice("workspace:".length)
          : server.name;
        await setWorkspaceExtensionOverride({
          workspaceId: validWorkspaceId,
          extensionKind: "mcp_server",
          itemKey,
          enabled: nextEnabled,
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

  const handleApproveServers = async (servers: readonly McpServerState[]) => {
    if (!validWorkspaceId) return;
    const items = servers
      .filter((srv) => Boolean(srv.declarationDigest))
      .map((srv) => ({
        extensionKind: "mcp_server" as const,
        itemKey: srv.id.startsWith("workspace:")
          ? srv.id.slice("workspace:".length)
          : srv.name,
        declarationDigest: srv.declarationDigest as string,
      }));
    if (items.length === 0) return;
    await runBusyMutation(async () => {
      await grantWorkspaceExtensionTrust({
        workspaceId: validWorkspaceId,
        items,
      });
      setReviewServers(null);
      await refresh();
    });
  };

  const handleRevokeServer = async (server: McpServerState) => {
    if (!validWorkspaceId) return;
    const itemKey = server.id.startsWith("workspace:")
      ? server.id.slice("workspace:".length)
      : server.name;
    await runBusyMutation(async () => {
      await revokeWorkspaceExtensionTrust({
        workspaceId: validWorkspaceId,
        extensionKind: "mcp_server",
        itemKey,
      });
      setReviewServers(null);
      await refresh();
    });
  };

  const handleRevokeAll = async () => {
    if (!validWorkspaceId) return;
    await runBusyMutation(async () => {
      await revokeWorkspaceExtensionTrust({
        workspaceId: validWorkspaceId,
        extensionKind: "mcp_server",
        itemKey: null,
      });
      setReviewServers(null);
      await refresh();
    });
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
        onOpenReview={(list) => setReviewServers([...list])}
        onRevokeServer={(srv) => void handleRevokeServer(srv)}
        onRevokeAllWorkspace={() => void handleRevokeAll()}
        onImportNativeServer={setImportingServer}
      />

      <ExternalMcpFormDialog
        open={formOpen}
        editingConfig={editingConfig}
        submitting={busy}
        onSubmitCreate={handleCreate}
        onSubmitUpdate={handleUpdate}
        onClose={() => {
          setFormOpen(false);
          setEditingConfig(null);
        }}
      />

      <NativeMcpImportDialog
        open={Boolean(importingServer?.nativeImportPreview)}
        preview={importingServer?.nativeImportPreview ?? null}
        existingUserServers={userConfigsQuery.data ?? []}
        workspaceServers={snapshot.mcpServers.filter(
          (srv) => srv.source === "workspace_declaration",
        )}
        submitting={busy}
        onSubmitImport={handleConfirmImport}
        onClose={() => setImportingServer(null)}
      />

      <WorkspaceTrustReviewDialog
        open={Boolean(reviewServers && reviewServers.length > 0)}
        servers={reviewServers ?? []}
        isManagedWorktree={snapshot.isManagedWorktree}
        nativeConfigNotices={snapshot.nativeConfigNotices}
        submitting={busy}
        onApproveServer={(srv) => void handleApproveServers([srv])}
        onApproveAll={(list) => void handleApproveServers(list)}
        onRevokeServer={(srv) => void handleRevokeServer(srv)}
        onRevokeAll={() => void handleRevokeAll()}
        onClose={() => setReviewServers(null)}
      />

      <ConfirmDialog
        open={Boolean(deletingServer)}
        tone="destructive"
        busy={busy}
        title={t("extensions.mcp.deleteConfirmTitle")}
        description={t("extensions.mcp.deleteConfirmDescription", {
          name: deletingServer?.name ?? "",
        })}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDeletingServer(null);
        }}
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => setDeletingServer(null)}
            >
              {t("extensions.mcp.form.cancel")}
            </Button>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              disabled={busy}
              onClick={() => void handleConfirmDelete()}
            >
              {t("extensions.mcp.deleteServer")}
            </Button>
          </div>
        }
      />
    </>
  );
}
