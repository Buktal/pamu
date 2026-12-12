/**
 * Bridges React startup lifecycle and uncaught UI failures to the desktop host.
 * Only failure categories cross IPC; exception messages and stacks stay out of local diagnostics.
 */
import type { UiFailure } from "@pamu/contracts";
import { invokeCommand, isDesktopHost } from "./bridge";
import { bindCommand } from "./transport";

const reported = new Set<UiFailure>();

const invokeReportUiFailure = bindCommand("reportUiFailure", (kind) =>
  invokeCommand<string>("report_ui_failure", { kind }),
);

const invokeNotifyMainWindowReady = bindCommand(
  "notifyMainWindowReady",
  async () => {
    await invokeCommand("main_window_ready");
  },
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
      .then((id) => console.error(`Pamu 界面错误编号：${id}`))
      .catch(() => console.error("Pamu 无法向桌面宿主报告界面异常"));
  });
}

// Captures script and promise failures without forwarding their contents.
export function watchUiFailures(): void {
  onDesktopHost(() => {
    window.addEventListener("error", () => reportUiFailure("script"));
    window.addEventListener("unhandledrejection", () =>
      reportUiFailure("unhandled_rejection"),
    );
  });
}

// Notifies the host after React commits the first screen.
export function notifyMainWindowReady(): void {
  onDesktopHost(() => {
    void invokeNotifyMainWindowReady().catch(() => reportUiFailure("script"));
  });
}
