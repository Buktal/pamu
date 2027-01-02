/**
 * Stateful IPC mutation, probing, native import, and OAuth 2.1 controller hook for
 * `ExternalMcpSection`, keeping the view component concise and purely declarative.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpServerConfig,
  ImportNativeMcpServerRequest,
  McpServerState,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  cancelExternalMcpOAuthLogin,
  cloneExternalMcpServer,
  createExternalMcpServer,
  deleteExternalMcpServer,
  importNativeMcpServer,
  listExternalMcpServers,
  probeExternalMcp,
  setWorkspaceExtensionOverride,
  signOutExternalMcpOAuth,
  startExternalMcpOAuthLogin,
  updateExternalMcpServer,
} from "@/agent/extensions";
import { useExtensionsScope } from "@/features/extensions/useWorkspaceExtensions";
import { extractErrorMessage } from "@/i18n";
import {
  appToast,
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  type NoticeErrorKey,
  useLifecycleStore,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
} from "@/state";
import type { ExternalMcpBatchCreateResult } from "./ExternalMcpJsonPasteFields";
import { runMcpBusyMutation } from "./mcpHelpers";

// Resolves the workspace override item key for a workspace-declared MCP server.
function resolveWorkspaceMcpItemKey(server: McpServerState): string {
  return server.id.startsWith("workspace:")
    ? server.id.slice("workspace:".length)
    : server.name;
}

// Applies an enable/disable toggle to either a user Pamu server or a workspace-declared server.
async function applyExternalMcpToggle(
  server: McpServerState,
  nextEnabled: boolean,
  validWorkspaceId: string | null,
): Promise<void> {
  if (server.source === "user_pamu") {
    if (validWorkspaceId !== null) {
      await setWorkspaceExtensionOverride({
        workspaceId: validWorkspaceId,
        extensionKind: "mcp_server",
        extensionKey: server.id,
        isEnabled: nextEnabled,
      });
    } else {
      await updateExternalMcpServer({ id: server.id, enabled: nextEnabled });
    }
    return;
  }
  if (server.source === "workspace_declaration" && validWorkspaceId) {
    await setWorkspaceExtensionOverride({
      workspaceId: validWorkspaceId,
      extensionKind: "mcp_server",
      extensionKey: resolveWorkspaceMcpItemKey(server),
      isEnabled: nextEnabled,
    });
  }
}

// Tracks an async per-server operation inside a React Set<string> state and surfaces errors via toast.
async function runTrackedServerIdAction(
  serverId: string,
  setIds: React.Dispatch<React.SetStateAction<Set<string>>>,
  operation: () => Promise<void>,
  fallbackErrorKey: NoticeErrorKey = "errors.saveSettingsFailed",
  shouldSuppressError?: () => boolean,
): Promise<void> {
  setIds((prev) => new Set(prev).add(serverId));
  try {
    await operation();
  } catch (error) {
    if (!shouldSuppressError?.()) {
      appToast.errorFromUnknown(error, fallbackErrorKey);
    }
  } finally {
    setIds((prev) => {
      const next = new Set(prev);
      next.delete(serverId);
      return next;
    });
  }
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

// Runs sequential batch creation under shared busy state, refreshing queries if any entry succeeded.
async function executeBatchServerCreate(params: {
  inputs: CreateExternalMcpServerInput[];
  busyRef: React.RefObject<boolean>;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setFormOpen: (open: boolean) => void;
  invalidateAll: () => Promise<void>;
}): Promise<ExternalMcpBatchCreateResult> {
  const { inputs, busyRef, setBusy, setFormOpen, invalidateAll } = params;
  if (busyRef.current) return { status: "busy" };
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
    if (failed.length === 0) setFormOpen(false);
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
}

// Builds OAuth 2.1 sign-in, cancel, and sign-out handlers for `useExternalMcpSectionController`.
function buildOAuthActionHandlers(params: {
  t: TFunction;
  setSigningInIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  cancelledOAuthIdsRef: React.RefObject<Set<string>>;
  runBusyMutation: (operation: () => Promise<void>) => Promise<void>;
  invalidateAll: () => Promise<void>;
}) {
  const {
    t,
    setSigningInIds,
    cancelledOAuthIdsRef,
    runBusyMutation,
    invalidateAll,
  } = params;
  return {
    handleOAuthSignIn: (server: McpServerState) => {
      cancelledOAuthIdsRef.current.delete(server.id);
      return runTrackedServerIdAction(
        server.id,
        setSigningInIds,
        async () => {
          await startExternalMcpOAuthLogin(server.id);
          appToast.success(
            t("externalMcp.oauth.signInSuccess", { name: server.name }),
          );
          await invalidateAll();
        },
        "errors.refreshExtensionsFailed",
        () => cancelledOAuthIdsRef.current.delete(server.id),
      );
    },
    handleOAuthCancelSignIn: async (server: McpServerState) => {
      cancelledOAuthIdsRef.current.add(server.id);
      try {
        await cancelExternalMcpOAuthLogin(server.id);
        await invalidateAll();
      } catch (error) {
        cancelledOAuthIdsRef.current.delete(server.id);
        appToast.errorFromUnknown(error, "errors.refreshExtensionsFailed");
      }
    },
    handleOAuthSignOut: (server: McpServerState) =>
      runBusyMutation(async () => {
        await signOutExternalMcpOAuth(server.id);
        appToast.success(
          t("externalMcp.oauth.signOutSuccess", { name: server.name }),
        );
        await invalidateAll();
      }),
  };
}

// Builds CRUD, toggle, probe, and native import handlers for `useExternalMcpSectionController`.
function buildServerMutationHandlers(params: {
  t: TFunction;
  scope: ReturnType<typeof useExtensionsScope>;
  deletingServer: McpServerState | null;
  busyRef: React.RefObject<boolean>;
  setBusy: React.Dispatch<React.SetStateAction<boolean>>;
  setFormOpen: (open: boolean) => void;
  setEditingConfig: (cfg: ExternalMcpServerConfig | null) => void;
  setDeletingServer: (srv: McpServerState | null) => void;
  setImportingServer: (srv: McpServerState | null) => void;
  setProbingIds: React.Dispatch<React.SetStateAction<Set<string>>>;
  runBusyMutation: (operation: () => Promise<void>) => Promise<void>;
  invalidateAll: () => Promise<void>;
}) {
  const { t, scope, deletingServer, runBusyMutation, invalidateAll } = params;
  return {
    handleCreate: (input: CreateExternalMcpServerInput) =>
      runBusyMutation(async () => {
        await createExternalMcpServer(input);
        params.setFormOpen(false);
        await invalidateAll();
      }),
    handleCreateBatch: (inputs: CreateExternalMcpServerInput[]) =>
      executeBatchServerCreate({
        inputs,
        busyRef: params.busyRef,
        setBusy: params.setBusy,
        setFormOpen: params.setFormOpen,
        invalidateAll,
      }),
    handleUpdate: (input: UpdateExternalMcpServerInput) =>
      runBusyMutation(async () => {
        await updateExternalMcpServer(input);
        params.setFormOpen(false);
        params.setEditingConfig(null);
        await invalidateAll();
      }),
    handleClone: (server: McpServerState) =>
      runBusyMutation(async () => {
        await cloneExternalMcpServer({ serverId: server.id });
        await invalidateAll();
      }),
    handleConfirmDelete: async () => {
      if (!deletingServer) return;
      await runBusyMutation(async () => {
        await deleteExternalMcpServer(deletingServer.id);
        params.setDeletingServer(null);
        await invalidateAll();
      });
    },
    handleConfirmImport: (request: ImportNativeMcpServerRequest) =>
      runBusyMutation(async () => {
        const result = await importNativeMcpServer({
          ...request,
          providerInstanceId:
            request.providerInstanceId ?? scope.effectiveProviderId ?? null,
        });
        params.setImportingServer(null);
        await invalidateAll();
        notifyMcpImportOutcome(result, t);
      }),
    handleToggle: (server: McpServerState, nextEnabled: boolean) =>
      runBusyMutation(async () => {
        await applyExternalMcpToggle(
          server,
          nextEnabled,
          scope.validWorkspaceId,
        );
        await invalidateAll();
      }),
    handleProbe: (server: McpServerState) =>
      runTrackedServerIdAction(
        server.id,
        params.setProbingIds,
        async () => {
          await probeExternalMcp({
            serverId: server.id,
            workspaceId: scope.validWorkspaceId,
            worktreePath: null,
          });
          await scope.refresh();
        },
        "errors.refreshExtensionsFailed",
      ),
  };
}

// Manages External MCP queries, dialog states, CRUD mutations, probing, and OAuth 2.1 actions.
export function useExternalMcpSectionController() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const scope = useExtensionsScope();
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
  const [signingInIds, setSigningInIds] = useState<Set<string>>(
    () => new Set(),
  );
  const cancelledOAuthIdsRef = useRef<Set<string>>(new Set());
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
    void useLifecycleStore.getState().refreshVaultRecoveryIfNeeded();
    await scope.refresh();
  };

  const runBusyMutation = async (operation: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await runMcpBusyMutation(setBusy, operation);
    } finally {
      busyRef.current = false;
    }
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

  const mutations = buildServerMutationHandlers({
    t,
    scope,
    deletingServer,
    busyRef,
    setBusy,
    setFormOpen,
    setEditingConfig,
    setDeletingServer,
    setImportingServer,
    setProbingIds,
    runBusyMutation,
    invalidateAll,
  });
  const oauth = buildOAuthActionHandlers({
    t,
    setSigningInIds,
    cancelledOAuthIdsRef,
    runBusyMutation,
    invalidateAll,
  });

  return {
    scope,
    userConfigs: userConfigsQuery.data,
    formOpen,
    editingConfig,
    deletingServer,
    importingServer,
    probingIds,
    signingInIds,
    busy,
    setDeletingServer,
    setImportingServer,
    openAddForm: () => {
      setEditingConfig(null);
      setFormOpen(true);
    },
    closeForm: () => {
      setFormOpen(false);
      setEditingConfig(null);
    },
    handleRefresh: () => {
      void invalidateAll().catch((error) => {
        appToast.errorFromUnknown(error, "errors.refreshExtensionsFailed");
      });
    },
    handleOpenEdit,
    ...mutations,
    ...oauth,
  };
}
