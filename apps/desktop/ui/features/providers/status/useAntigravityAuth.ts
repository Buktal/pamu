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
import i18n, { extractErrorMessage } from "@/i18n";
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
  setIsLoggingOut: (loggingOut: boolean) => void;
  setIsRefreshingModels: (refreshing: boolean) => void;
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
    setIsLoggingOut,
    setIsRefreshingModels,
    setRefreshedModelCount,
  } = params;

  useEffect(() => {
    setPhase("idle");
    setAuthUrl(null);
    setHint(null);
    setError(null);
    setIsLoggingOut(false);
    setIsRefreshingModels(false);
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
    }).then(
      (dispose) => {
        if (active) {
          unlisten = dispose;
        } else {
          dispose();
        }
      },
      (err) => {
        console.warn(
          "[pamu] failed to subscribe Antigravity auth events:",
          err,
        );
        if (active) {
          setError(
            extractErrorMessage(err) || i18n.t("provider.authSubscribeFailed"),
          );
        }
      },
    );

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
    setIsLoggingOut,
    setIsRefreshingModels,
    setPhase,
    setRefreshedModelCount,
  ]);
}

export interface AntigravityAuthRunnerParams {
  enabled: boolean;
  instanceId: string;
  workspacePath: string | null;
  queryClient: ReturnType<typeof useSafeQueryClient>;
  onAuthChangedRef: { current: ((instanceId: string) => void) | undefined };
  isCurrentInstance: (targetInstanceId: string) => boolean;
  isLoggingOut: boolean;
  isRefreshingModels: boolean;
  setPhase: (phase: AntigravityLoginPhase) => void;
  setAuthUrl: (url: string | null) => void;
  setHint: (hint: string | null) => void;
  setError: (error: string | null) => void;
  setIsLoggingOut: (loggingOut: boolean) => void;
  setIsRefreshingModels: (refreshing: boolean) => void;
  setRefreshedModelCount: (count: number | null) => void;
}

// Executes one instance-guarded Antigravity login start against the host transport.
async function runStartLogin(
  params: AntigravityAuthRunnerParams,
): Promise<void> {
  if (!params.enabled) return;
  const targetId = params.instanceId;
  params.setPhase("starting");
  params.setAuthUrl(null);
  params.setHint(null);
  params.setError(null);
  try {
    const result = await startAntigravityLogin(targetId);
    if (!params.isCurrentInstance(targetId)) return;
    if (!result.started) params.setPhase("idle");
  } catch (err) {
    if (!params.isCurrentInstance(targetId)) return;
    params.setPhase("failed");
    params.setError(
      extractErrorMessage(err) || i18n.t("provider.authLoginFailed"),
    );
  }
}

// Executes one instance-guarded Antigravity login cancellation against the host transport.
async function runCancelLogin(
  params: AntigravityAuthRunnerParams,
): Promise<void> {
  if (!params.enabled) return;
  const targetId = params.instanceId;
  try {
    await cancelAntigravityLogin(targetId);
    if (!params.isCurrentInstance(targetId)) return;
    params.setPhase("cancelled");
    params.setAuthUrl(null);
  } catch (err) {
    if (!params.isCurrentInstance(targetId)) return;
    params.setError(
      extractErrorMessage(err) || i18n.t("provider.authCancelFailed"),
    );
  }
}

// Executes one instance-guarded Antigravity logout and catalog cache invalidation.
async function runLogout(params: AntigravityAuthRunnerParams): Promise<void> {
  if (!params.enabled || params.isLoggingOut) return;
  const targetId = params.instanceId;
  params.setIsLoggingOut(true);
  params.setError(null);
  try {
    await logoutAntigravity(targetId);
    if (!params.isCurrentInstance(targetId)) return;
    params.setPhase("idle");
    params.setAuthUrl(null);
    params.setHint(null);
    void params.queryClient.invalidateQueries({
      queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
    });
    params.onAuthChangedRef.current?.(targetId);
  } catch (err) {
    if (!params.isCurrentInstance(targetId)) return;
    params.setError(
      extractErrorMessage(err) || i18n.t("provider.authLogoutFailed"),
    );
  } finally {
    if (params.isCurrentInstance(targetId)) params.setIsLoggingOut(false);
  }
}

// Executes one instance-guarded Antigravity model catalog refresh against the host transport.
async function runRefreshModels(
  params: AntigravityAuthRunnerParams,
): Promise<void> {
  if (!params.enabled || params.isRefreshingModels) return;
  const targetId = params.instanceId;
  params.setIsRefreshingModels(true);
  params.setError(null);
  try {
    const snapshot = await refreshAntigravityModels({
      instanceId: targetId,
      workspacePath: params.workspacePath?.trim() || ".",
    });
    if (!params.isCurrentInstance(targetId)) return;
    if (snapshot.error) {
      params.setError(snapshot.error);
    } else {
      params.setRefreshedModelCount(snapshot.models.length);
      void params.queryClient.invalidateQueries({
        queryKey: PROVIDER_CATALOG_QUERY_PREFIX,
      });
    }
  } catch (err) {
    if (!params.isCurrentInstance(targetId)) return;
    params.setError(
      extractErrorMessage(err) || i18n.t("provider.authRefreshModelsFailed"),
    );
  } finally {
    if (params.isCurrentInstance(targetId)) params.setIsRefreshingModels(false);
  }
}

// Creates instance-guarded async handlers for Antigravity OAuth login, logout, and model refresh.
export function createAntigravityAuthRunner(
  params: AntigravityAuthRunnerParams,
) {
  return {
    startLogin: () => runStartLogin(params),
    cancelLogin: () => runCancelLogin(params),
    logout: () => runLogout(params),
    refreshModels: () => runRefreshModels(params),
  };
}

// Memoizes instance-guarded async Antigravity auth actions for React consumers.
function useAntigravityAuthActions(params: AntigravityAuthRunnerParams) {
  const paramsRef = useRef(params);
  paramsRef.current = params;
  const startLogin = useCallback(() => runStartLogin(paramsRef.current), []);
  const cancelLogin = useCallback(() => runCancelLogin(paramsRef.current), []);
  const logout = useCallback(() => runLogout(paramsRef.current), []);
  const refreshModels = useCallback(
    () => runRefreshModels(paramsRef.current),
    [],
  );
  return { startLogin, cancelLogin, logout, refreshModels };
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
  const activeInstanceIdRef = useRef(instanceId);
  activeInstanceIdRef.current = instanceId;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCurrentInstance = useCallback(
    (targetInstanceId: string) =>
      mountedRef.current && activeInstanceIdRef.current === targetInstanceId,
    [],
  );

  useAntigravityAuthSubscription({
    enabled,
    instanceId,
    queryClient,
    onAuthChangedRef,
    setPhase,
    setAuthUrl,
    setHint,
    setError,
    setIsLoggingOut,
    setIsRefreshingModels,
    setRefreshedModelCount,
  });

  const { startLogin, cancelLogin, logout, refreshModels } =
    useAntigravityAuthActions({
      enabled,
      instanceId,
      workspacePath,
      queryClient,
      onAuthChangedRef,
      isCurrentInstance,
      isLoggingOut,
      isRefreshingModels,
      setPhase,
      setAuthUrl,
      setHint,
      setError,
      setIsLoggingOut,
      setIsRefreshingModels,
      setRefreshedModelCount,
    });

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
