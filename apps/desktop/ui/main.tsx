import "./App.css";
import { QueryClientProvider } from "@tanstack/react-query";
import React from "react";
import ReactDOM from "react-dom/client";
import {
  DesktopHostRequiredNotice,
  DiagnosticBundleDialog,
} from "@/features/shell";
import { StartupRecoveryGate } from "@/features/storage";
import App from "./App";
import { isDesktopHost } from "./agent/desktop";
import { reportUiFailure, watchUiFailures } from "./agent/startup";
import "./i18n";
import { appQueryClient } from "./lib/queryClient";
// Local variable fonts for UI body, monospace code, and brand wordmark; Chinese falls back to system fonts.
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/source-serif-4";
import "katex/dist/katex.min.css";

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
      <QueryClientProvider client={appQueryClient}>
        <StartupRecoveryGate recoveryExtraSlot={<DiagnosticBundleDialog />}>
          <App />
        </StartupRecoveryGate>
      </QueryClientProvider>
    </React.StrictMode>,
  );
}
