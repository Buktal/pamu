/**
 * Lifecycle driver and React hook for the embedded provider setup terminal modal.
 * Spawns a workspace-free setup PTY in the user home directory, tracks status transitions,
 * triggers the caller's readiness recheck once when the command reaches `exited`, and reclaims
 * the PTY process tree on stop, retry, close, or unmount.
 */
import type { TerminalSessionInfo } from "@pamu/contracts";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  closeTerminal,
  createSetupTerminal,
  stopTerminal,
} from "@/agent/client";
import { extractErrorMessage } from "@/i18n";
import type { SetupTerminalRequest } from "@/state";
import type {
  TerminalConnectionState,
  TerminalDimensions,
} from "./terminalViewportController";

export interface SetupTerminalSessionSnapshot {
  session: TerminalSessionInfo | null;
  spawning: boolean;
  spawnError: string | null;
  actionError: string | null;
  stopping: boolean;
  connectionState: TerminalConnectionState;
  rechecking: boolean;
}

export interface SetupTerminalSessionDriver {
  start: (dimensions?: TerminalDimensions) => Promise<void>;
  handleSessionChange: (updated: TerminalSessionInfo) => void;
  handleConnectionStateChange: (state: TerminalConnectionState) => void;
  handleClosed: (terminalId: string) => void;
  stop: () => Promise<void>;
  retry: (dimensions?: TerminalDimensions) => Promise<void>;
  dispose: () => void;
  getSnapshot: () => SetupTerminalSessionSnapshot;
}

export interface UseSetupTerminalSessionResult
  extends SetupTerminalSessionSnapshot {
  handleSessionChange: (updated: TerminalSessionInfo) => void;
  handleConnectionStateChange: (state: TerminalConnectionState) => void;
  handleClosed: (terminalId: string) => void;
  handleStop: () => Promise<void>;
  handleRetry: () => void;
}

function formatSetupError(error: unknown): string {
  return extractErrorMessage(error) ?? String(error);
}

// Awaits the caller's sync or async readiness recheck and delivers completion or error in finally.
function runExitRecheck(
  onExitRecheck: () => unknown,
  onSettled: (error: string | null) => void,
): void {
  let pending: unknown;
  try {
    pending = onExitRecheck();
  } catch (error) {
    onSettled(formatSetupError(error));
    return;
  }
  let recheckError: string | null = null;
  void Promise.resolve(pending)
    .catch((error: unknown) => {
      recheckError = formatSetupError(error);
    })
    .finally(() => {
      onSettled(recheckError);
    });
}

const INITIAL_SNAPSHOT: SetupTerminalSessionSnapshot = {
  session: null,
  spawning: false,
  spawnError: null,
  actionError: null,
  stopping: false,
  connectionState: "connecting",
  rechecking: false,
};

// Applies a terminal close event, exiting live sessions so Retry and recheck unblock cleanly.
function applySetupTerminalClosed(
  state: SetupTerminalSessionSnapshot,
  terminalId: string,
  emit: (patch: Partial<SetupTerminalSessionSnapshot>) => void,
  triggerExitRecheck: (id: string) => void,
): void {
  if (state.session?.terminalId !== terminalId) return;
  if (state.session.status !== "exited") {
    emit({
      session: { ...state.session, status: "exited", pid: null },
      stopping: false,
      actionError: null,
    });
    triggerExitRecheck(terminalId);
  } else if (state.stopping) {
    emit({ stopping: false });
  }
}

// Runs `stopTerminal(id)` while guarding stale generations and naturally-exited sessions.
async function runStopSetupSession(params: {
  id: string;
  myGen: number;
  getGen: () => number;
  isDisposed: () => boolean;
  getActiveId: () => string | null;
  getState: () => SetupTerminalSessionSnapshot;
  emit: (patch: Partial<SetupTerminalSessionSnapshot>) => void;
  triggerExitRecheck: (terminalId: string) => void;
}): Promise<void> {
  const {
    id,
    myGen,
    getGen,
    isDisposed,
    getActiveId,
    getState,
    emit,
    triggerExitRecheck,
  } = params;
  emit({ stopping: true, actionError: null });
  try {
    const updated = await stopTerminal(id);
    if (isDisposed() || myGen !== getGen()) return;
    const apply =
      getActiveId() === id && getState().session?.status !== "exited";
    emit({
      ...(apply ? { session: updated } : undefined),
      stopping: false,
      actionError: null,
    });
    if (apply && updated.status === "exited") {
      triggerExitRecheck(updated.terminalId);
    }
  } catch (error) {
    if (isDisposed() || myGen !== getGen()) return;
    emit({
      ...(getActiveId() === id && getState().session?.status !== "exited"
        ? { actionError: formatSetupError(error) }
        : undefined),
      stopping: false,
    });
  }
}

// Pure async driver owning setup PTY spawn, exit-triggered readiness recheck, stop, retry, and cleanup.
export function createSetupTerminalSessionDriver(
  request: SetupTerminalRequest,
  onChange: (snapshot: SetupTerminalSessionSnapshot) => void,
): SetupTerminalSessionDriver {
  let state: SetupTerminalSessionSnapshot = { ...INITIAL_SNAPSHOT };
  let activeTerminalId: string | null = null;
  let recheckedTerminalId: string | null = null;
  let generation = 0;
  let disposed = false;

  const emit = (patch: Partial<SetupTerminalSessionSnapshot>) => {
    state = { ...state, ...patch };
    if (!disposed) onChange(state);
  };

  const closeActive = () => {
    const id = activeTerminalId;
    activeTerminalId = null;
    if (id) {
      void closeTerminal(id).catch(() => {});
    }
  };

  const triggerExitRecheck = (terminalId: string) => {
    if (recheckedTerminalId === terminalId) return;
    recheckedTerminalId = terminalId;
    const onExitRecheck = request.onExitRecheck;
    if (!onExitRecheck) return;
    const myGen = generation;
    emit({ rechecking: true });
    runExitRecheck(onExitRecheck, (recheckError) => {
      if (disposed || myGen !== generation) return;
      emit(
        recheckError !== null
          ? { rechecking: false, actionError: recheckError }
          : { rechecking: false },
      );
    });
  };

  const start = async (dimensions?: TerminalDimensions) => {
    const myGen = ++generation;
    closeActive();
    recheckedTerminalId = null;
    emit({
      session: null,
      spawning: true,
      spawnError: null,
      actionError: null,
      stopping: false,
      connectionState: "connecting",
      rechecking: false,
    });

    try {
      const created = await createSetupTerminal({
        provider: request.provider,
        action: request.action,
        label: request.label ?? null,
        ...(dimensions
          ? { cols: dimensions.cols, rows: dimensions.rows }
          : undefined),
      });
      if (disposed || myGen !== generation) {
        void closeTerminal(created.terminalId).catch(() => {});
        return;
      }
      activeTerminalId = created.terminalId;
      emit({ session: created, spawning: false });
      if (created.status === "exited") {
        triggerExitRecheck(created.terminalId);
      }
    } catch (error) {
      if (disposed || myGen !== generation) return;
      emit({ spawnError: formatSetupError(error), spawning: false });
    }
  };

  return {
    start,
    handleSessionChange: (updated) => {
      if (disposed || updated.terminalId !== activeTerminalId) return;
      if (state.session?.status === "exited" && updated.status !== "exited")
        return;
      emit({
        session: updated,
        ...(updated.status === "exited" ? { actionError: null } : undefined),
      });
      if (updated.status === "exited") triggerExitRecheck(updated.terminalId);
    },
    handleConnectionStateChange: (connectionState) => {
      if (disposed) return;
      emit({ connectionState });
    },
    handleClosed: (terminalId) => {
      if (activeTerminalId === terminalId) {
        activeTerminalId = null;
      }
      applySetupTerminalClosed(state, terminalId, emit, triggerExitRecheck);
    },
    stop: () => {
      const id = activeTerminalId;
      if (!id || state.stopping || disposed) return Promise.resolve();
      return runStopSetupSession({
        id,
        myGen: generation,
        getGen: () => generation,
        isDisposed: () => disposed,
        getActiveId: () => activeTerminalId,
        getState: () => state,
        emit,
        triggerExitRecheck,
      });
    },
    retry: (dimensions) => start(dimensions),
    dispose: () => {
      disposed = true;
      generation += 1;
      closeActive();
    },
    getSnapshot: () => state,
  };
}

// Measures viewport dimensions across up to 2 animation frames before invoking `onReady` so PTYs spawn at real size.
function scheduleMeasuredStart(
  measureDimensions: (() => TerminalDimensions | null) | undefined,
  onReady: (dims: TerminalDimensions | undefined) => void,
): () => void {
  if (!measureDimensions) {
    onReady(undefined);
    return () => {};
  }
  const immediate = measureDimensions();
  if (immediate) {
    onReady(immediate);
    return () => {};
  }
  if (typeof requestAnimationFrame !== "function") {
    onReady(undefined);
    return () => {};
  }
  let cancelled = false;
  let rafId = 0;
  let remainingFrames = 2;
  const poll = () => {
    if (cancelled) return;
    const measured = measureDimensions();
    if (measured || remainingFrames <= 0) {
      onReady(measured ?? undefined);
      return;
    }
    remainingFrames -= 1;
    rafId = requestAnimationFrame(poll);
  };
  rafId = requestAnimationFrame(poll);
  return () => {
    cancelled = true;
    if (rafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
    }
  };
}

export function useSetupTerminalSession(
  request: SetupTerminalRequest | null,
  measureDimensions?: () => TerminalDimensions | null,
): UseSetupTerminalSessionResult {
  const [snapshot, setSnapshot] =
    useState<SetupTerminalSessionSnapshot>(INITIAL_SNAPSHOT);
  const driverRef = useRef<SetupTerminalSessionDriver | null>(null);
  const measureRef = useRef(measureDimensions);
  measureRef.current = measureDimensions;

  useEffect(() => {
    if (!request) {
      driverRef.current?.dispose();
      driverRef.current = null;
      setSnapshot(INITIAL_SNAPSHOT);
      return;
    }

    const driver = createSetupTerminalSessionDriver(request, setSnapshot);
    driverRef.current = driver;
    const cancelMeasure = scheduleMeasuredStart(measureRef.current, (dims) => {
      if (driverRef.current === driver) {
        void driver.start(dims);
      }
    });

    return () => {
      cancelMeasure();
      driver.dispose();
      if (driverRef.current === driver) {
        driverRef.current = null;
      }
    };
  }, [request]);

  const handleSessionChange = useCallback((updated: TerminalSessionInfo) => {
    driverRef.current?.handleSessionChange(updated);
  }, []);

  const handleConnectionStateChange = useCallback(
    (state: TerminalConnectionState) => {
      driverRef.current?.handleConnectionStateChange(state);
    },
    [],
  );

  const handleClosed = useCallback((terminalId: string) => {
    driverRef.current?.handleClosed(terminalId);
  }, []);

  const handleStop = useCallback(async () => {
    await driverRef.current?.stop();
  }, []);

  const handleRetry = useCallback(() => {
    void driverRef.current?.retry(measureRef.current?.() ?? undefined);
  }, []);

  return {
    ...snapshot,
    handleSessionChange,
    handleConnectionStateChange,
    handleClosed,
    handleStop,
    handleRetry,
  };
}
