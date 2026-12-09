/**
 * Startup delayed silent update check scheduler and React hook for the desktop auto-updater.
 * Triggers a single check after `AUTO_UPDATE_STARTUP_DELAY_MS` once settings hydrate on desktop,
 * cancelling cleanly on toggle-off, disabled updater status, or component unmount.
 */

import {
  AUTO_UPDATE_STARTUP_DELAY_MS,
  type DesktopUpdateState,
  type DesktopUpdateStatus,
} from "@pamu/contracts";
import { useEffect, useRef } from "react";
import { isDesktopHost } from "@/agent/shell";
import { useUpdaterStore } from "./updaterStore";

export interface StartupUpdateCheckInput {
  hydrated: boolean;
  autoCheckUpdates: boolean;
  desktopHost: boolean;
  updaterStatus: DesktopUpdateStatus;
}

export interface StartupUpdateCheckSchedulerOptions {
  delayMs?: number;
  checkForUpdates: () => Promise<DesktopUpdateState>;
  setTimeoutFn?: (
    callback: () => void,
    ms: number,
  ) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface StartupUpdateCheckScheduler {
  sync: (input: StartupUpdateCheckInput) => void;
  dispose: () => void;
}

// Creates a single-shot 15-second startup silent update check scheduler that cancels cleanly on disable or unmount.
export function createStartupUpdateCheckScheduler({
  delayMs = AUTO_UPDATE_STARTUP_DELAY_MS,
  checkForUpdates,
  setTimeoutFn = globalThis.setTimeout,
  clearTimeoutFn = globalThis.clearTimeout,
}: StartupUpdateCheckSchedulerOptions): StartupUpdateCheckScheduler {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let triggered = false;

  // Cancels any armed startup check timer without marking the session check as executed.
  const cancelPending = () => {
    if (timer !== null) {
      clearTimeoutFn(timer);
      timer = null;
    }
  };

  return {
    sync(input) {
      const eligible =
        input.hydrated &&
        input.autoCheckUpdates &&
        input.desktopHost &&
        input.updaterStatus !== "disabled";

      if (!eligible) {
        cancelPending();
        return;
      }
      if (triggered || timer !== null) {
        return;
      }

      timer = setTimeoutFn(() => {
        timer = null;
        triggered = true;
        void checkForUpdates();
      }, delayMs);
    },
    dispose() {
      cancelPending();
    },
  };
}

// React hook running a single 15-second delayed silent update check after startup settings hydrate on desktop.
export function useStartupUpdateCheck(params: {
  hydrated: boolean;
  autoCheckUpdates: boolean;
  updaterStatus: DesktopUpdateStatus;
}): void {
  const schedulerRef = useRef<StartupUpdateCheckScheduler | null>(null);

  if (schedulerRef.current === null) {
    schedulerRef.current = createStartupUpdateCheckScheduler({
      delayMs: AUTO_UPDATE_STARTUP_DELAY_MS,
      checkForUpdates: () => useUpdaterStore.getState().checkForUpdates(),
    });
  }

  useEffect(() => {
    schedulerRef.current?.sync({
      hydrated: params.hydrated,
      autoCheckUpdates: params.autoCheckUpdates,
      desktopHost: isDesktopHost(),
      updaterStatus: params.updaterStatus,
    });
  }, [params.autoCheckUpdates, params.hydrated, params.updaterStatus]);

  useEffect(
    () => () => {
      schedulerRef.current?.dispose();
    },
    [],
  );
}
