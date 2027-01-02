/**
 * State & mutation hook for Settings -> General -> Command line (pamu) user-level PATH setup.
 * Syncs with TanStack Query and invalidates Local MCP Service queries after install/uninstall
 * so portable `pamu` vs absolute executable previews stay immediately consistent.
 */

import type { CliPathStatus } from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  getCliPathStatus,
  installCliPath,
  uninstallCliPath,
} from "@/agent/shell";
import { extractErrorMessage } from "@/i18n";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  CLI_PATH_STATUS_QUERY_KEY,
  LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX,
  LOCAL_MCP_STATE_QUERY_KEY,
} from "@/state";

export type CliPathActionNotice = "installed" | "uninstalled" | null;

export interface CliPathSettingController {
  status: CliPathStatus | null;
  loading: boolean;
  busy: boolean;
  notice: CliPathActionNotice;
  error: string | null;
  onInstall: () => Promise<void>;
  onUninstall: () => Promise<void>;
  onRetry: () => void;
}

// Loads and mutates user-level `pamu` CLI PATH status while keeping Local MCP previews synchronized.
export function useCliPathSetting(): CliPathSettingController {
  const { t } = useTranslation();
  const queryClient = useSafeQueryClient();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<CliPathActionNotice>(null);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);

  const statusQuery = useQuery(
    {
      queryKey: CLI_PATH_STATUS_QUERY_KEY,
      queryFn: () => getCliPathStatus(),
    },
    queryClient,
  );

  const runAction = useCallback(
    async (
      task: () => Promise<CliPathStatus>,
      successNotice: Exclude<CliPathActionNotice, null>,
    ) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setError(null);
      setNotice(null);
      try {
        const updated = await task();
        queryClient.setQueryData(CLI_PATH_STATUS_QUERY_KEY, updated);
        setNotice(successNotice);
        void queryClient.invalidateQueries({
          queryKey: LOCAL_MCP_STATE_QUERY_KEY,
        });
        void queryClient.invalidateQueries({
          queryKey: LOCAL_MCP_CLIENT_PREVIEW_QUERY_PREFIX,
        });
      } catch (err) {
        setError(
          extractErrorMessage(err) ?? t("errors.codes.host_command_failed"),
        );
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [queryClient, t],
  );

  const onInstall = useCallback(
    () => runAction(() => installCliPath(), "installed"),
    [runAction],
  );

  const onUninstall = useCallback(
    () => runAction(() => uninstallCliPath(), "uninstalled"),
    [runAction],
  );

  const loadError = statusQuery.isError
    ? (extractErrorMessage(statusQuery.error) ?? null)
    : null;

  return {
    status: statusQuery.data ?? null,
    loading: statusQuery.isPending,
    busy,
    notice,
    error: error ?? loadError,
    onInstall,
    onUninstall,
    onRetry: () => {
      setError(null);
      void statusQuery.refetch();
    },
  };
}
