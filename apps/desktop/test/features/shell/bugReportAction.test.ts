/**
 * Behavioral tests for the shared GitHub bug-report host action (`buildCurrentBugReportUrl` / `openBugReport`)
 * and click-to-URL wiring across all desktop entry points:
 * generic entry points (TitleBarHelpMenu, AboutDialog, AboutSettingsSection, DiagnosticBundleDialog) omit `area`,
 * while error surfaces (TurnFailureCard, UpdaterErrorBanner / AboutSettingsSection / UpdateStatusDialog) pre-fill
 * their exact area and traceable Pamu Error ID.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import type { DesktopUpdateState, FailureDetail } from "@pamu/contracts";
import React, {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { AboutSettingsSection } from "@/features/settings/AboutSettingsSection";
import {
  buildCurrentBugReportUrl,
  openBugReport,
} from "@/features/shell/diagnostics/bugReportAction";
import {
  DiagnosticBundleDialog,
  DiagnosticBundleDialogBody,
} from "@/features/shell/diagnostics/DiagnosticBundleDialog";
import { PAMU_BUG_REPORT_BASE_URL } from "@/features/shell/diagnostics/feedbackLinks";
import { AboutDialog } from "@/features/shell/titlebar/AboutDialog";
import { TitleBarHelpMenu } from "@/features/shell/titlebar/TitleBarHelpMenu";
import { TurnFailureCard } from "@/features/threads/turn/TurnFailureCard";
import { UpdaterErrorBanner } from "@/features/updater/UpdaterErrorBanner";
import { UpdateStatusDialog } from "@/features/updater/UpdateStatusDialog";
import {
  createInitialUpdateState,
  useUpdaterStore,
} from "@/features/updater/updaterStore";
import i18n from "@/i18n";
import { useDialogStore, useSettingsStore } from "@/state";
import {
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";
import { resetUpdaterStoreForTesting } from "../updater/resetUpdaterStore";

type AnyElement = ReactElement<Record<string, unknown>>;

// Module-level SSR probe component that executes a render callback under React's active hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Invokes a React function component inside a real SSR hook dispatcher, reading live client Zustand snapshots.
function renderElementOnce(element: AnyElement): ReactNode {
  let captured: ReactNode = null;
  const Component = element.type as (
    props: Record<string, unknown>,
  ) => ReactNode;
  const syncStoreSpy = spyOn(React, "useSyncExternalStore").mockImplementation(
    (_subscribe, getSnapshot) => getSnapshot(),
  );
  try {
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(RenderProbe, {
          run: () => {
            captured = Component(element.props);
          },
        }),
      ),
    );
  } finally {
    syncStoreSpy.mockRestore();
  }
  return captured;
}

// Finds an element by `data-testid` and invokes its `onClick` handler directly after asserting both exist.
function clickByTestId(node: ReactNode, testId: string): void {
  const found = findByTestId(node, testId);
  expect(found).not.toBeNull();
  if (!found) return;
  const onClick = found.props.onClick;
  expect(typeof onClick).toBe("function");
  (onClick as () => void)();
}

// Recursively traverses a React element tree, expanding project function components until the target `data-testid` is found.
function findByTestId(node: ReactNode, testId: string): AnyElement | null {
  if (!node) return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const el = node as AnyElement;
  if (el.props["data-testid"] === testId) {
    return el;
  }
  // Traverse children directly first so portal/context shells like Base UI Dialog reveal inner props immediately.
  if (el.props.children !== undefined) {
    const childArray = Children.toArray(el.props.children as ReactNode);
    for (const child of childArray) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
  }
  // Expand function components that are not Base UI primitives so nested buttons and callbacks are reachable.
  if (typeof el.type === "function") {
    const name = el.type.name || "";
    const skipPrimitive =
      name.startsWith("Dialog") ||
      name.startsWith("DropdownMenu") ||
      name.startsWith("Tooltip") ||
      name === "Button" ||
      name === "Switch" ||
      name === "Badge" ||
      name === "Separator" ||
      name === "Spinner";
    if (!skipPrimitive) {
      return findByTestId(renderElementOnce(el), testId);
    }
  }
  return null;
}

// Seeds deterministic shell and updater store metadata for URL wiring verification.
function seedHostMetadata(
  updateOverrides: Partial<DesktopUpdateState> = {},
): void {
  useSettingsStore.setState({
    hostInfo: {
      version: "0.1.0",
      platform: "windows",
      logDir: "C:\\Users\\demo\\AppData\\Local\\Pamu\\logs",
    },
  });
  useDialogStore.setState({
    aboutOpen: true,
    diagnosticBundleOpen: true,
  });
  useUpdaterStore.setState({
    dialogOpen: true,
    state: {
      ...createInitialUpdateState(),
      currentVersion: "0.1.0",
      packagingKind: "nsis",
      ...updateOverrides,
    },
  });
}

afterEach(() => {
  resetTestTransports();
  resetUpdaterStoreForTesting();
  useSettingsStore.setState({
    hostInfo: { version: "0.1.0", platform: "windows", logDir: null },
  });
  useDialogStore.setState({
    aboutOpen: false,
    diagnosticBundleOpen: false,
  });
});

describe("buildCurrentBugReportUrl and openBugReport", () => {
  test("generic openBugReport() omits area and error_id while pre-filling template, version, and environment", () => {
    const opened: string[] = [];
    openBugReport(undefined, {
      openUrl: (url) => opened.push(url),
      snapshot: {
        version: "0.1.0",
        platform: "windows",
        packagingKind: "nsis",
      },
    });

    expect(opened).toHaveLength(1);
    const parsed = new URL(opened[0]);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(PAMU_BUG_REPORT_BASE_URL);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("version")).toBe("0.1.0");
    expect(parsed.searchParams.get("environment")).toBe("Windows (NSIS)");
    expect(parsed.searchParams.has("area")).toBe(false);
    expect(parsed.searchParams.has("error_id")).toBe(false);
  });

  test("reads live Zustand hostInfo and updater state by default and falls back to hostInfo.version", () => {
    seedHostMetadata({ currentVersion: "", packagingKind: "dmg" });
    useSettingsStore.setState({
      hostInfo: { version: "0.2.3", platform: "macos", logDir: null },
    });

    const parsed = new URL(buildCurrentBugReportUrl());
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("version")).toBe("0.2.3");
    expect(parsed.searchParams.get("environment")).toBe("macOS (DMG)");
    expect(parsed.searchParams.has("area")).toBe(false);
    expect(parsed.searchParams.has("error_id")).toBe(false);
  });

  test("TurnFailureCard context pre-fills exact area=Thread & Turn Execution and error_id", () => {
    const opened: string[] = [];
    openBugReport(
      { area: "Thread & Turn Execution", errorId: "PAMU-TURN-01" },
      {
        openUrl: (url) => opened.push(url),
        snapshot: {
          version: "0.1.0",
          platform: "linux",
          packagingKind: "appimage",
        },
      },
    );

    expect(opened).toHaveLength(1);
    const parsed = new URL(opened[0]);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("version")).toBe("0.1.0");
    expect(parsed.searchParams.get("environment")).toBe("Linux (AppImage)");
    expect(parsed.searchParams.get("area")).toBe("Thread & Turn Execution");
    expect(parsed.searchParams.get("error_id")).toBe("PAMU-TURN-01");
  });

  test("UpdaterErrorBanner context pre-fills exact area=Auto-Updater & Diagnostics and error_id", () => {
    const opened: string[] = [];
    openBugReport(
      { area: "Auto-Updater & Diagnostics", errorId: "PAMU-UPD-01" },
      {
        openUrl: (url) => opened.push(url),
        snapshot: {
          version: "0.1.0",
          platform: "macos",
          packagingKind: "dmg",
        },
      },
    );

    expect(opened).toHaveLength(1);
    const parsed = new URL(opened[0]);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("version")).toBe("0.1.0");
    expect(parsed.searchParams.get("environment")).toBe("macOS (DMG)");
    expect(parsed.searchParams.get("area")).toBe("Auto-Updater & Diagnostics");
    expect(parsed.searchParams.get("error_id")).toBe("PAMU-UPD-01");
  });
});

describe("component click-to-URL Report Issue wiring", () => {
  test("generic entry points (TitleBarHelpMenu, AboutDialog, AboutSettingsSection, DiagnosticBundleDialog) open URL without area", () => {
    const opened: string[] = [];
    installTestTransports({
      shell: {
        openExternalUrl: async (url: string) => {
          opened.push(url);
        },
      },
    });
    seedHostMetadata();

    // 1. TitleBarHelpMenu -> Report a bug item
    clickByTestId(createElement(TitleBarHelpMenu), "help-menu-report-bug");

    // 2. AboutDialog -> Report a bug button
    clickByTestId(createElement(AboutDialog), "about-dialog-report-bug-button");

    // 3. AboutSettingsSection -> Feedback Report a bug button
    clickByTestId(
      createElement(AboutSettingsSection),
      "about-report-bug-button",
    );

    // 4. DiagnosticBundleDialog -> passes generic onReportIssue to DiagnosticBundleDialogBody
    const diagRoot = renderElementOnce(
      createElement(DiagnosticBundleDialog),
    ) as AnyElement;
    let bodyOnReportIssue: (() => void) | undefined;
    const locateBody = (node: ReactNode): void => {
      if (!node || bodyOnReportIssue) return;
      if (Array.isArray(node)) {
        for (const item of node) locateBody(item);
        return;
      }
      if (!isValidElement(node)) return;
      const el = node as AnyElement;
      if (el.type === DiagnosticBundleDialogBody) {
        bodyOnReportIssue = el.props.onReportIssue as () => void;
        return;
      }
      if (el.props.children !== undefined) {
        for (const child of Children.toArray(el.props.children as ReactNode)) {
          locateBody(child);
        }
      }
    };
    locateBody(diagRoot);
    expect(bodyOnReportIssue).toBeDefined();

    // Verify DiagnosticBundleDialogBody wires that callback directly to its saved-export Report Issue button.
    clickByTestId(
      createElement(DiagnosticBundleDialogBody, {
        state: {
          loading: false,
          loadError: null,
          activeExcerptPath: null,
          preview: {
            schemaVersion: 1,
            generatedAtMs: 0,
            appVersion: "0.1.0",
            runId: "run-1",
            suggestedFileName: "diag.zip",
            maxBytes: 10_485_760,
            totalCompressedBytes: 512,
            totalUncompressedBytes: 1024,
            truncated: false,
            includedEvents: 1,
            omittedEvents: 0,
            includedErrorWarnEvents: 0,
            omittedErrorWarnEvents: 0,
            includedTimeRange: null,
            files: [],
            excludedStores: ["secrets/"],
            redactionSummary: {
              secretReplacements: 0,
              homePathReplacements: 0,
              workspacePathReplacements: 0,
              sensitiveFieldReplacements: 0,
              rules: [],
            },
            excerpts: [],
          },
          exportPhase: {
            kind: "saved",
            result: {
              saved: true,
              filePath: "diag.zip",
              bytesWritten: 512,
              truncated: false,
              includedEvents: 1,
              omittedEvents: 0,
            },
          },
        },
        onRefresh: () => {},
        onSelectExcerpt: () => {},
        onReportIssue: bodyOnReportIssue,
      }),
      "diagnostic-bundle-report-issue-button",
    );

    expect(opened).toHaveLength(4);
    for (const href of opened) {
      const parsed = new URL(href);
      expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
      expect(parsed.searchParams.get("version")).toBe("0.1.0");
      expect(parsed.searchParams.get("environment")).toBe("Windows (NSIS)");
      expect(parsed.searchParams.has("area")).toBe(false);
      expect(parsed.searchParams.has("error_id")).toBe(false);
    }
  });

  test("TurnFailureCard default click opens URL with area=Thread & Turn Execution and detail.errorId, and honors injected onReportIssue", () => {
    const opened: string[] = [];
    installTestTransports({
      shell: {
        openExternalUrl: async (url: string) => {
          opened.push(url);
        },
      },
    });
    seedHostMetadata();

    const detail: FailureDetail = {
      category: "provider",
      code: "500",
      summary: "Provider crashed",
      errorId: "PAMU-TURN-01",
      retryable: true,
      rawDetail: null,
      rawDetailTruncated: false,
    };

    clickByTestId(
      createElement(TurnFailureCard, {
        detail,
        canRetry: true,
        retryDisabled: false,
        onRetry: () => {},
      }),
      "turn-failure-report-issue-button",
    );

    expect(opened).toHaveLength(1);
    const parsed = new URL(opened[0]);
    expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
    expect(parsed.searchParams.get("area")).toBe("Thread & Turn Execution");
    expect(parsed.searchParams.get("error_id")).toBe("PAMU-TURN-01");
    expect(parsed.searchParams.get("version")).toBe("0.1.0");
    expect(parsed.searchParams.get("environment")).toBe("Windows (NSIS)");

    let customCalls = 0;
    clickByTestId(
      createElement(TurnFailureCard, {
        detail,
        canRetry: false,
        retryDisabled: false,
        onRetry: () => {},
        onReportIssue: () => {
          customCalls += 1;
        },
      }),
      "turn-failure-report-issue-button",
    );
    expect(customCalls).toBe(1);
    expect(opened).toHaveLength(1);
  });

  test("UpdaterErrorBanner omits button without onReportIssue, and AboutSettingsSection + UpdateStatusDialog wire area=Auto-Updater & Diagnostics + errorId", () => {
    const opened: string[] = [];
    installTestTransports({
      shell: {
        openExternalUrl: async (url: string) => {
          opened.push(url);
        },
      },
    });
    const errorState: DesktopUpdateState = {
      ...createInitialUpdateState(),
      status: "error",
      currentVersion: "0.1.0",
      packagingKind: "nsis",
      errorContext: "verify",
      errorId: "PAMU-UPD-01",
      message: "Signature verification failed",
      canRetry: true,
    };
    seedHostMetadata(errorState);

    // Pure UpdaterErrorBanner without onReportIssue renders no Report Issue button.
    const withoutCallback = findByTestId(
      createElement(UpdaterErrorBanner, {
        state: errorState,
        testId: "probe-updater-error",
      }),
      "probe-updater-error-report-issue",
    );
    expect(withoutCallback).toBeNull();

    // Pure UpdaterErrorBanner with onReportIssue invokes callback on click.
    let bannerCalls = 0;
    clickByTestId(
      createElement(UpdaterErrorBanner, {
        state: errorState,
        testId: "probe-updater-error",
        onReportIssue: () => {
          bannerCalls += 1;
        },
      }),
      "probe-updater-error-report-issue",
    );
    expect(bannerCalls).toBe(1);

    // Container 1: AboutSettingsSection -> UpdaterErrorBanner Report Issue button.
    clickByTestId(
      createElement(AboutSettingsSection),
      "about-update-error-report-issue",
    );

    // Container 2: UpdateStatusDialog -> UpdaterErrorBanner Report Issue button.
    clickByTestId(
      createElement(UpdateStatusDialog),
      "update-dialog-error-report-issue",
    );

    expect(opened).toHaveLength(2);
    for (const href of opened) {
      const parsed = new URL(href);
      expect(parsed.searchParams.get("template")).toBe("bug_report.yml");
      expect(parsed.searchParams.get("version")).toBe("0.1.0");
      expect(parsed.searchParams.get("environment")).toBe("Windows (NSIS)");
      expect(parsed.searchParams.get("area")).toBe(
        "Auto-Updater & Diagnostics",
      );
      expect(parsed.searchParams.get("error_id")).toBe("PAMU-UPD-01");
    }
  });
});
