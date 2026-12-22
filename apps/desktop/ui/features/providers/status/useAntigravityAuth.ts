/**
 * React hook driving Google Antigravity in-app OAuth login, cancellation, logout,
 * live OAuth URL fallback, and explicit per-model catalog refresh.
 */

import type { AntigravityAuthEvent } from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  cancelAntigravityLogin,
  logoutAntigravity,
  refreshAntigravityModels,
  startAntigravityLogin,
  subscribeAntigravityAuthEvents,
} from "@/agent/antigravityAuth";
import { extractErrorMessage } from "@/i18n";
import { useSafeQueryClient } from "@/lib/queryClient";
import { PROVIDER_CATALOG_QUERY_PREFIX } from "@/state";

export type AntigravityLoginPhase =
  | "idle"
  | "starting"
  | "awaiting_browser"
  | "completed"
  | "cancelled"
  | "failed";

export interface UseAntigravityAuthParams {
  instanceId: string;
  enabled: boolean;
  workspacePath?: string | null;
  onAuthChanged?: (instanceId: string) => void;
}

interface AntigravityEventHandlers {
  setPhase: (phase: AntigravityLoginPhase) => void;
  setAuthUrl: (url: string | null) => void;
  setHint: (hint: string | null) => void;
  setError: (error: string | null) => void;
  onCompleted: () => void;
}

// Applies one live Antigravity OAuth backend event to hook state and completion callbacks.
function applyAntigravityAuthEvent(
  event: AntigravityAuthEvent,
  handlers: AntigravityEventHandlers,
): void {
  switch (event.type) {
    case "started":
      handlers.setPhase("starting");
      handlers.setError(null);
      break;
    case "authUrl":
      handlers.setPhase("awaiting_browser");
      handlers.setAuthUrl(event.url);
      break;
    case "hint":
      handlers.setHint(event.message);
      break;
    case "completed":
      handlers.setPhase("completed");
      handlers.setAuthUrl(null);
      handlers.setError(null);
      handlers.onCompleted();
      break;
    case "cancelled":
      handlers.setPhase("cancelled");
      handlers.setAuthUrl(null);
      break;
    case "failed":
      handlers.setPhase("failed");
      handlers.setAuthUrl(null);
      handlers.setError(event.reason);
      break;
  }
}

// Resets per-instance OAuth UI state and subscribes to host Antigravity auth events while enabled.
function useAntigravityAuthSubscription(params: {
  enabled: boolean;
  instanceId: string;
  queryClient: ReturnType<typeof useSafeQueryClient>;
  onAuthChangedRef: { current: ((instanceId: string) => void) | undefined };
  setPhase: (phase: AntigravityLoginPhase) => void;
  setAuthUrl: (url: string | null) => void;
  setHint: (hint: string | null) => void;
  setError: (error: string | null) => void;
  setRefreshedModelCount: (count: number | null) => void;
}): void {
  const {
    enabled,
    instanceId,
    queryClient,
    onAuthChangedRef,
    setPhase,
    setAuthUrl,
    setHint,
    setError,
    setRefreshedModelCount,
  } = params;

  useEffect(() => {
    setPhase("idle");
    setAuthUrl(null);
    setHint(null);
    setError(null);
    setRefreshedModelCount(null);
    if (!enabled) return;
    let active = true;
    let unlisten: (() => void) | null = null;

    void subscribeAntigravityAuthEvents((event: AntigravityAuthEvent) => {
      if (!active || event.instanceId !== instanceId) return;
      applyAntigravityAuthEvent(event, {
        setPhase,
        setAuthUrl,
        setHint,
        setError,
        onCompleted: () => {
          void queryClient.invalidateQueries({
            queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
          });
          onAuthChangedRef.current?.(instanceId);
        },
      });
    }).then((dispose) => {
      if (active) {
        unlisten = dispose;
      } else {
        dispose();
      }
    });

    return () => {
      active = false;
      unlisten?.();
    };
  }, [
    enabled,
    instanceId,
    onAuthChangedRef,
    queryClient,
    setAuthUrl,
    setError,
    setHint,
    setPhase,
    setRefreshedModelCount,
  ]);
}

// Manages live Antigravity OAuth login events, logout, and explicit model refresh for one instance.
export function useAntigravityAuth({
  instanceId,
  enabled,
  workspacePath = null,
  onAuthChanged,
}: UseAntigravityAuthParams) {
  const [phase, setPhase] = useState<AntigravityLoginPhase>("idle");
  const [authUrl, setAuthUrl] = useState<string | null>(null);
  const [hint, setHint] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [isRefreshingModels, setIsRefreshingModels] = useState(false);
  const [refreshedModelCount, setRefreshedModelCount] = useState<number | null>(
    null,
  );
  const queryClient = useSafeQueryClient();
  const onAuthChangedRef = useRef(onAuthChanged);
  onAuthChangedRef.current = onAuthChanged;

  useAntigravityAuthSubscription({
    enabled,
    instanceId,
    queryClient,
    onAuthChangedRef,
    setPhase,
    setAuthUrl,
    setHint,
    setError,
    setRefreshedModelCount,
  });

  const startLogin = useCallback(async () => {
    if (!enabled) return;
    setPhase("starting");
    setAuthUrl(null);
    setHint(null);
    setError(null);
    try {
      const result = await startAntigravityLogin(instanceId);
      if (!result.started) {
        setPhase("idle");
      }
    } catch (err) {
      setPhase("failed");
      setError(extractErrorMessage(err) || "Login failed");
    }
  }, [enabled, instanceId]);

  const cancelLogin = useCallback(async () => {
    if (!enabled) return;
    try {
      await cancelAntigravityLogin(instanceId);
      setPhase("cancelled");
      setAuthUrl(null);
    } catch (err) {
      setError(extractErrorMessage(err) || "Cancel failed");
    }
  }, [enabled, instanceId]);

  const logout = useCallback(async () => {
    if (!enabled || isLoggingOut) return;
    setIsLoggingOut(true);
    setError(null);
    try {
      await logoutAntigravity(instanceId);
      setPhase("idle");
      setAuthUrl(null);
      setHint(null);
      void queryClient.invalidateQueries({
        queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
      });
      onAuthChangedRef.current?.(instanceId);
    } catch (err) {
      setError(extractErrorMessage(err) || "Logout failed");
    } finally {
      setIsLoggingOut(false);
    }
  }, [enabled, instanceId, isLoggingOut, queryClient]);

  const refreshModels = useCallback(async () => {
    if (!enabled || isRefreshingModels) return;
    setIsRefreshingModels(true);
    setError(null);
    try {
      const snapshot = await refreshAntigravityModels({
        instanceId,
        workspacePath: workspacePath?.trim() || ".",
      });
      if (snapshot.error) {
        setError(snapshot.error);
      } else {
        setRefreshedModelCount(snapshot.models.length);
        void queryClient.invalidateQueries({
          queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
        });
      }
    } catch (err) {
      setError(extractErrorMessage(err) || "Model refresh failed");
    } finally {
      setIsRefreshingModels(false);
    }
  }, [enabled, instanceId, isRefreshingModels, queryClient, workspacePath]);

  const isLoginInProgress =
    phase === "starting" || phase === "awaiting_browser";

  return {
    phase,
    isLoginInProgress,
    authUrl,
    hint,
    error,
    isLoggingOut,
    isRefreshingModels,
    refreshedModelCount,
    startLogin,
    cancelLogin,
    logout,
    refreshModels,
  };
}
