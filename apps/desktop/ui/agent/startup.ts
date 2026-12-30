/**
 * Bridges React startup lifecycle and uncaught UI failures to the desktop host.
 * Only failure categories cross IPC; exception messages and stacks stay out of local diagnostics.
 */
import { commands as ipcCommands, type UiFailure } from "@pamu/contracts";
import { isDesktopHost, unwrapCommand, unwrapVoidCommand } from "./bridge";
import { bindCommand } from "./transport";

const reported = new Set<UiFailure>();
let disposeUiFailureWatch: (() => void) | null = null;

const invokeReportUiFailure = bindCommand("reportUiFailure", (kind) =>
  unwrapCommand(() => ipcCommands.shellReportUiFailure(kind)),
);

const invokeNotifyMainWindowReady = bindCommand("notifyMainWindowReady", () =>
  unwrapVoidCommand(() => ipcCommands.shellMainWindowReady()),
);

// Runs `action` only inside the desktop WebView: the one host-environment decision for startup reports.
function onDesktopHost(action: () => void): void {
  if (!isDesktopHost()) return;
  action();
}

// Reports each failure category once per document and exposes the host's identifier.
export function reportUiFailure(kind: UiFailure): void {
  onDesktopHost(() => {
    if (reported.has(kind)) return;
    reported.add(kind);
    void invokeReportUiFailure(kind)
      .then((id) => console.error(`Pamu UI error ID: ${id}`))
      .catch(() =>
        console.error("Pamu failed to report UI failure to desktop host"),
      );
  });
}

// Captures script and promise failures idempotently and returns a cleanup handle.
export function watchUiFailures(): () => void {
  if (!isDesktopHost() || typeof window === "undefined") {
    return () => {};
  }
  if (disposeUiFailureWatch) {
    return disposeUiFailureWatch;
  }
  const onError = () => reportUiFailure("script");
  const onUnhandledRejection = () => reportUiFailure("unhandled_rejection");
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onUnhandledRejection);
  const dispose = () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onUnhandledRejection);
    if (disposeUiFailureWatch === dispose) {
      disposeUiFailureWatch = null;
    }
  };
  disposeUiFailureWatch = dispose;
  return dispose;
}

// Clears recorded UI failure categories and tears down any active global failure listeners.
export function resetUiFailureReporting(): void {
  disposeUiFailureWatch?.();
  disposeUiFailureWatch = null;
  reported.clear();
}

// Notifies the host after React commits the first screen or recovers from the render error boundary.
export function notifyMainWindowReady(): void {
  onDesktopHost(() => {
    void invokeNotifyMainWindowReady()
      .then(() => {
        reported.delete("render");
        reported.delete("recoverable");
      })
      .catch(() => reportUiFailure("script"));
  });
}
