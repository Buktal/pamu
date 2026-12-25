import "./App.css";
import { QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import { ErrorBoundary } from "react-error-boundary";
import { AppErrorFallback, DesktopHostRequiredNotice } from "@/features/shell";
import App from "./App";
import { isDesktopHost } from "./agent/bridge";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
import "./i18n";
import { appQueryClient } from "./lib/queryClient";
// Local variable font for monospace code; UI sans uses OS native sans-serif stack.
import "@fontsource-variable/jetbrains-mono";

const root = document.getElementById("root");
if (!root) {
  reportUiFailure("render");
} else if (!isDesktopHost()) {
  // Outside the Tauri desktop WebView, render a calm desktop-only notice without mounting the workbench or invoking IPC.
  ReactDOM.createRoot(root).render(
    <React.StrictMode>
      <DesktopHostRequiredNotice />
    </React.StrictMode>,
  );
} else {
  watchUiFailures();
  ReactDOM.createRoot(root, {
    onCaughtError: () => reportUiFailure("recoverable"),
    onRecoverableError: () => reportUiFailure("recoverable"),
    onUncaughtError: () => reportUiFailure("render"),
  }).render(
    <React.StrictMode>
      <ErrorBoundary FallbackComponent={AppErrorFallback}>
        <QueryClientProvider client={appQueryClient}>
          <App />
        </QueryClientProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
