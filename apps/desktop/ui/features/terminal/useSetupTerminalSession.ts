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
import type { SetupTerminalRequest } from "@/state";
import type { TerminalConnectionState } from "./terminalViewportController";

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
  start: () => Promise<void>;
  handleSessionChange: (updated: TerminalSessionInfo) => void;
  handleConnectionStateChange: (state: TerminalConnectionState) => void;
  handleClosed: (terminalId: string) => void;
  stop: () => Promise<void>;
  retry: () => Promise<void>;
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
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return String(error);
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

  const start = async () => {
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
    stop: async () => {
      const id = activeTerminalId;
      if (!id || state.stopping || disposed) return;
      const myGen = generation;
      emit({ stopping: true, actionError: null });
      try {
        const updated = await stopTerminal(id);
        if (disposed || myGen !== generation) return;
        const apply =
          activeTerminalId === id && state.session?.status !== "exited";
        emit({
          ...(apply ? { session: updated } : undefined),
          stopping: false,
          actionError: null,
        });
        if (apply && updated.status === "exited") {
          triggerExitRecheck(updated.terminalId);
        }
      } catch (error) {
        if (disposed || myGen !== generation) return;
        emit({
          ...(activeTerminalId === id && state.session?.status !== "exited"
            ? { actionError: formatSetupError(error) }
            : undefined),
          stopping: false,
        });
      }
    },
    retry: () => start(),
    dispose: () => {
      disposed = true;
      generation += 1;
      closeActive();
    },
    getSnapshot: () => state,
  };
}

export function useSetupTerminalSession(
  request: SetupTerminalRequest | null,
): UseSetupTerminalSessionResult {
  const [snapshot, setSnapshot] =
    useState<SetupTerminalSessionSnapshot>(INITIAL_SNAPSHOT);
  const driverRef = useRef<SetupTerminalSessionDriver | null>(null);

  useEffect(() => {
    if (!request) {
      driverRef.current?.dispose();
      driverRef.current = null;
      setSnapshot(INITIAL_SNAPSHOT);
      return;
    }

    const driver = createSetupTerminalSessionDriver(request, setSnapshot);
    driverRef.current = driver;
    void driver.start();

    return () => {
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
    void driverRef.current?.retry();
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
