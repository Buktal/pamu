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
// Local variable fonts for monospace code and brand wordmark; UI sans uses OS native sans-serif stack.
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/source-serif-4";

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
      <ErrorBoundary
        FallbackComponent={AppErrorFallback}
        onError={() => reportUiFailure("render")}
      >
        <QueryClientProvider client={appQueryClient}>
          <App />
        </QueryClientProvider>
      </ErrorBoundary>
    </React.StrictMode>,
  );
}
