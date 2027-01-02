/**
 * State & mutation controller for Settings -> Agents -> Local MCP Service.
 * Coordinates TanStack Query snapshot loading, optimistic-safe patches, port validation/rebinding,
 * on-demand Bearer token copy/rotation, and external client config preview & safe write.
 */
import {
  LOCAL_MCP_MAX_HTTP_PORT,
  LOCAL_MCP_MIN_HTTP_PORT,
  type LocalMcpClientConfigPreview,
  type LocalMcpClientTarget,
  type LocalMcpSettingsPatch,
  type LocalMcpStateSnapshot,
} from "@pamu/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getLocalMcpState,
  previewLocalMcpClientConfig,
  readLocalMcpHttpToken,
  rebindLocalMcpHttpPort,
  regenerateLocalMcpHttpToken,
  updateLocalMcpSettings,
  writeLocalMcpClientConfig,
} from "@/agent/shell";
import { extractErrorMessage } from "@/i18n";
import { writeClipboardText } from "@/lib/clipboard";
import {
  appToast,
  LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX,
  LOCAL_MCP_STATE_QUERY_KEY,
  useSettingsStore,
} from "@/state";

export const ORDERED_LOCAL_MCP_CLIENTS: readonly LocalMcpClientTarget[] = [
  "antigravity",
  "claude_code",
  "codex",
  "cursor",
];

// Validates a user-entered TCP port string against Pamu's non-privileged port bounds (1024..65535).
export function parseLocalMcpHttpPortInput(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d{4,5}$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (
    !Number.isInteger(parsed) ||
    parsed < LOCAL_MCP_MIN_HTTP_PORT ||
    parsed > LOCAL_MCP_MAX_HTTP_PORT
  ) {
    return null;
  }
  return parsed;
}

// Builds a safe fallback snapshot from already-loaded desktop settings while the live host query hydrates.
export function buildFallbackLocalMcpState(
  settings: LocalMcpStateSnapshot["settings"],
): LocalMcpStateSnapshot {
  return {
    settings,
    httpRunning: false,
    httpUrl:
      settings.httpPort !== null
        ? `http://127.0.0.1:${settings.httpPort}/mcp`
        : null,
    httpBoundPort: null,
    hasHttpAuthToken: settings.httpAuthTokenSecretRef !== null,
    httpAuthTokenMasked: null,
    httpError: null,
    httpPortInUse: null,
    stdioCommand: "pamu",
    stdioArgs: ["mcp"],
  };
}

// Formats a LAN-mode endpoint template using the active or configured TCP port.
export function formatLocalMcpLanEndpointTemplate(
  state: LocalMcpStateSnapshot,
): string | null {
  const port = state.httpBoundPort ?? state.settings.httpPort;
  if (port === null) return null;
  return `http://<this-device-ip>:${port}/mcp`;
}

export interface LocalMcpSettingsController {
  state: LocalMcpStateSnapshot;
  stateLoading: boolean;
  loadError: string | null;
  retryLoad: () => void;
  selectedClient: LocalMcpClientTarget;
  onSelectClient: (client: LocalMcpClientTarget) => void;
  clientPreview: LocalMcpClientConfigPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  retryPreview: () => void;
  writeError: string | null;
  dismissWriteError: () => void;
  busy: boolean;
  writingConfig: boolean;
  portDraft: string;
  portError: string | null;
  portDirty: boolean;
  onPortDraftChange: (value: string) => void;
  onCommitPort: () => Promise<void>;
  onPatchSettings: (patch: LocalMcpSettingsPatch) => Promise<void>;
  onRebindFreePort: () => Promise<void>;
  onCopyHttpToken: () => Promise<boolean>;
  onRegenerateHttpToken: () => Promise<void>;
  onWriteClientConfig: () => Promise<void>;
}

// Manages external client selection, preview fetching, and atomic write error state.
function useLocalMcpClientConfig(
  queryClient: ReturnType<typeof useQueryClient>,
) {
  const { t } = useTranslation();
  const [selectedClient, setSelectedClient] =
    useState<LocalMcpClientTarget>("antigravity");
  const [writingConfig, setWritingConfig] = useState(false);
  const [writeError, setWriteError] = useState<string | null>(null);

  const previewQuery = useQuery({
    queryKey: [...LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX, selectedClient],
    queryFn: () => previewLocalMcpClientConfig(selectedClient),
  });

  const onWriteClientConfig = useCallback(async () => {
    if (writingConfig) return;
    setWritingConfig(true);
    setWriteError(null);
    try {
      const result = await writeLocalMcpClientConfig(selectedClient);
      const clientLabel = t(`localMcp.clients.${selectedClient}`);
      appToast.success(
        result.backupPath
          ? t("localMcp.writeSuccessWithBackupToast", { client: clientLabel })
          : t("localMcp.writeSuccessToast", { client: clientLabel }),
      );
      void queryClient.invalidateQueries({
        queryKey: [...LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX, selectedClient],
      });
    } catch (error) {
      setWriteError(
        extractErrorMessage(error) ??
          t("errors.codes.local_mcp_config_write_failed"),
      );
    } finally {
      setWritingConfig(false);
    }
  }, [queryClient, selectedClient, t, writingConfig]);

  return {
    selectedClient,
    onSelectClient: (client: LocalMcpClientTarget) => {
      setSelectedClient(client);
      setWriteError(null);
    },
    clientPreview: previewQuery.data ?? null,
    previewLoading:
      previewQuery.isPending || (previewQuery.isFetching && !previewQuery.data),
    previewError: previewQuery.isError
      ? (extractErrorMessage(previewQuery.error) ??
        t("localMcp.previewErrorDescription"))
      : null,
    retryPreview: () => void previewQuery.refetch(),
    writingConfig,
    writeError,
    dismissWriteError: () => setWriteError(null),
    onWriteClientConfig,
  };
}

// Hooks Local MCP settings queries, mutations, port draft validation, and client config actions.
export function useLocalMcpSettings(): LocalMcpSettingsController {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const storeLocalMcp = useSettingsStore((s) => s.settings.localMcp);
  const [busy, setBusy] = useState(false);
  const [portDraft, setPortDraft] = useState(
    storeLocalMcp.httpPort !== null ? String(storeLocalMcp.httpPort) : "",
  );
  const [portError, setPortError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const stateQuery = useQuery({
    queryKey: LOCAL_MCP_STATE_QUERY_KEY,
    queryFn: () => getLocalMcpState(),
  });
  const clientConfig = useLocalMcpClientConfig(queryClient);

  const effectiveState =
    stateQuery.data ?? buildFallbackLocalMcpState(storeLocalMcp);
  const activePortText =
    effectiveState.httpBoundPort !== null
      ? String(effectiveState.httpBoundPort)
      : effectiveState.settings.httpPort !== null
        ? String(effectiveState.settings.httpPort)
        : "";

  useEffect(() => {
    setPortDraft(activePortText);
    setPortError(null);
  }, [activePortText]);

  const runMutation = useCallback(
    async (task: () => Promise<LocalMcpStateSnapshot>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        const snapshot = await task();
        queryClient.setQueryData(LOCAL_MCP_STATE_QUERY_KEY, snapshot);
        useSettingsStore.getState().syncLocalMcpSettings(snapshot.settings);
      } catch (error) {
        appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [queryClient],
  );

  const onPatchSettings = useCallback(
    (patch: LocalMcpSettingsPatch) =>
      runMutation(() => updateLocalMcpSettings(patch)),
    [runMutation],
  );

  const onCommitPort = useCallback(async () => {
    const parsed = parseLocalMcpHttpPortInput(portDraft);
    if (parsed === null) {
      setPortError(t("localMcp.httpPortInvalid"));
      return;
    }
    setPortError(null);
    await onPatchSettings({ httpPort: parsed });
  }, [onPatchSettings, portDraft, t]);

  const onCopyHttpToken = useCallback(async () => {
    try {
      const result = await readLocalMcpHttpToken();
      const copied = await writeClipboardText(result.token);
      if (!copied) return false;
      appToast.success(t("localMcp.tokenCopiedToast"));
      return true;
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.loadSettingsFailed");
      return false;
    }
  }, [t]);

  return {
    state: effectiveState,
    stateLoading: stateQuery.isPending,
    loadError: stateQuery.isError
      ? (extractErrorMessage(stateQuery.error) ??
        t("localMcp.loadFailedDescription"))
      : null,
    retryLoad: () => void stateQuery.refetch(),
    ...clientConfig,
    busy,
    portDraft,
    portError,
    portDirty: portDraft.trim() !== activePortText,
    onPortDraftChange: (value) => {
      setPortDraft(value);
      if (portError) setPortError(null);
    },
    onCommitPort,
    onPatchSettings,
    onRebindFreePort: () => runMutation(() => rebindLocalMcpHttpPort()),
    onCopyHttpToken,
    onRegenerateHttpToken: () =>
      runMutation(async () => {
        const next = await regenerateLocalMcpHttpToken();
        appToast.success(t("localMcp.tokenRegeneratedToast"));
        return next;
      }),
  };
}
