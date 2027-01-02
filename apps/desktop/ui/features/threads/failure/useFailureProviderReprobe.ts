/**
 * Manages guarded provider reprobe state and stale-instance cancellation for `TurnFailureCard`.
 */

import { useEffect, useRef, useState } from "react";
import { probeProviderInstance } from "@/agent/client";
import { extractErrorMessage } from "@/i18n";

// Tracks a live 1-second tick for rate-limit countdowns when no static `nowMs` override is supplied.
export function useRateLimitLiveNowMs(
  nowMs: number | undefined,
  enabled: boolean,
  remainingMs: number | null,
): number {
  const [liveNowMs, setLiveNowMs] = useState<number>(() => nowMs ?? Date.now());
  const shouldTick =
    nowMs === undefined && enabled && remainingMs !== null && remainingMs > 0;
  useEffect(() => {
    if (!shouldTick) return;
    const timer = setInterval(() => setLiveNowMs(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [shouldTick]);
  return nowMs ?? liveNowMs;
}

export interface ProbeFeedbackState {
  ok: boolean;
  message: string;
}

// Tracks guarded provider reprobe execution without updating feedback after unmount or instance switches.
export function useFailureProviderReprobe(params: {
  instanceId: string | null;
  summaryText: string;
  reprobeOkMessage: string;
  formatReprobeFailed: (reason: string) => string;
}) {
  const { instanceId, summaryText, reprobeOkMessage, formatReprobeFailed } =
    params;
  const [probing, setProbing] = useState(false);
  const [probeFeedback, setProbeFeedback] = useState<ProbeFeedbackState | null>(
    null,
  );
  const probingRef = useRef(false);
  const probeGenRef = useRef(0);
  const mountedRef = useRef(true);
  const activeInstanceIdRef = useRef(instanceId);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (activeInstanceIdRef.current !== instanceId) {
      activeInstanceIdRef.current = instanceId;
      probeGenRef.current += 1;
      probingRef.current = false;
      setProbing(false);
      setProbeFeedback(null);
    }
  }, [instanceId]);

  const handleReprobe = async () => {
    if (!instanceId || probingRef.current) return;
    const probeGen = ++probeGenRef.current;
    probingRef.current = true;
    setProbing(true);
    setProbeFeedback(null);
    try {
      const status = await probeProviderInstance(instanceId, {
        refreshQuota: true,
      });
      if (
        !mountedRef.current ||
        probeGenRef.current !== probeGen ||
        activeInstanceIdRef.current !== instanceId
      ) {
        return;
      }
      setProbeFeedback(
        status.status === "available"
          ? { ok: true, message: reprobeOkMessage }
          : {
              ok: false,
              message: formatReprobeFailed(status.reason ?? ""),
            },
      );
    } catch (error) {
      if (
        !mountedRef.current ||
        probeGenRef.current !== probeGen ||
        activeInstanceIdRef.current !== instanceId
      ) {
        return;
      }
      setProbeFeedback({
        ok: false,
        message: formatReprobeFailed(extractErrorMessage(error) || summaryText),
      });
    } finally {
      if (probeGenRef.current === probeGen) {
        probingRef.current = false;
        if (mountedRef.current) setProbing(false);
      }
    }
  };

  return { probing, probeFeedback, handleReprobe };
}
