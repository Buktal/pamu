/**
 * Component and behavior tests for `AppErrorFallback`:
 * verifies Copy Error Details formatting, direct `exportDiagnosticBundle` execution
 * (without `useDialogStore` portals or React Query), disabled/saved/cancelled/error states,
 * and Report Issue wiring.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DiagnosticBundleExportResult } from "@pamu/contracts";
import {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import {
  AppErrorFallback,
  formatRenderErrorDetails,
} from "@/features/shell/lifecycle/AppErrorFallback";
import i18n from "@/i18n";
import { PAMU_BUG_REPORT_BASE_URL } from "@/lib/feedbackLinks";
import { useDialogStore } from "@/state";

type AnyElement = ReactElement<Record<string, unknown>>;

// Recursively locates a React element by data-testid.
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
  if (el.props["data-testid"] === testId) return el;
  if (el.props.children !== undefined) {
    for (const child of Children.toArray(el.props.children as ReactNode)) {
      const found = findByTestId(child, testId);
      if (found) return found;
    }
  }
  return null;
}

// Module-level SSR probe component executing a render callback under React's hook dispatcher.
function RenderProbe({ run }: { run: () => void }) {
  run();
  return null;
}

// Captures the rendered element tree of AppErrorFallback under React's SSR hook dispatcher.
function renderFallbackTree(error: unknown): ReactNode {
  let captured: ReactNode = null;
  renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(RenderProbe, {
        run: () => {
          captured = AppErrorFallback({
            error,
            resetErrorBoundary: () => {},
          });
        },
      }),
    ),
  );
  return captured;
}

afterEach(async () => {
  resetTestTransports();
  useDialogStore.setState({ diagnosticBundleOpen: false });
  await i18n.changeLanguage("zh-CN");
});

describe("AppErrorFallback", () => {
  test("formats Error instances, plain strings, and objects for Copy Error Details", () => {
    const errWithStack = new Error("render boom");
    errWithStack.stack = "Error: render boom\n    at Workbench (App.tsx:10:5)";
    expect(formatRenderErrorDetails(errWithStack)).toBe(errWithStack.stack);

    const errWithoutStack = new TypeError("missing prop");
    errWithoutStack.stack = "";
    expect(formatRenderErrorDetails(errWithoutStack)).toBe(
      "TypeError: missing prop",
    );

    expect(formatRenderErrorDetails("plain string failure")).toBe(
      "plain string failure",
    );
    expect(formatRenderErrorDetails({ code: 500 })).toContain('"code": 500');
  });

  test("renders Copy Error Details, Export Diagnostic Bundle, Report Issue, Reload Window, and Retry controls", async () => {
    await i18n.changeLanguage("en-US");
    const html = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(AppErrorFallback, {
          error: new Error("crash"),
          resetErrorBoundary: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="app-error-boundary-fallback"');
    expect(html).toContain('data-testid="app-error-copy-details-button"');
    expect(html).toContain('data-testid="app-error-export-diagnostics-button"');
    expect(html).toContain('data-testid="app-error-report-issue-button"');
    expect(html).toContain("Copy error details");
    expect(html).toContain("Export diagnostic bundle");
    expect(html).toContain("Report issue");
    expect(html).toContain("Reload window");
    expect(html).toContain("Try again");
  });

  test("invokes exportDiagnosticBundle directly without opening useDialogStore modal and handles saved, cancelled, and error outcomes", async () => {
    let exportCalls = 0;
    let exportImpl: () => Promise<DiagnosticBundleExportResult> = async () => ({
      saved: true,
      filePath: "/tmp/pamu-crash-diagnostics.zip",
      bytesWritten: 2048,
      truncated: false,
      includedEvents: 10,
      omittedEvents: 0,
    });
    const openedUrls: string[] = [];

    installTestTransports({
      shell: {
        exportDiagnosticBundle: async () => {
          exportCalls += 1;
          return exportImpl();
        },
        openExternalUrl: async (url) => {
          openedUrls.push(url);
        },
      },
    });

    const tree = renderFallbackTree(new Error("fatal render error"));
    const exportButton = findByTestId(
      tree,
      "app-error-export-diagnostics-button",
    );
    expect(exportButton).not.toBeNull();
    if (!exportButton) return;
    expect(exportButton.props.disabled).toBe(false);

    // 1. Saved export calls host directly without touching ShellDialogsHost dialogStore.
    await (exportButton.props.onClick as () => Promise<void>)();
    expect(exportCalls).toBe(1);
    expect(useDialogStore.getState().diagnosticBundleOpen).toBe(false);

    // 2. Cancelled export resolves cleanly without throwing.
    exportImpl = async () => ({
      saved: false,
      filePath: null,
      bytesWritten: 0,
      truncated: false,
      includedEvents: 0,
      omittedEvents: 0,
    });
    await (exportButton.props.onClick as () => Promise<void>)();
    expect(exportCalls).toBe(2);

    // 3. Rejected export is handled inline without throwing unhandled rejections.
    exportImpl = async () => {
      throw createCommandFailure(
        "diagnostic_bundle_failed",
        "Disk full",
        "PM-DIAG-99",
      );
    };
    await (exportButton.props.onClick as () => Promise<void>)();
    expect(exportCalls).toBe(3);

    // 4. Report Issue opens GitHub bug report URL via shell transport.
    const reportButton = findByTestId(tree, "app-error-report-issue-button");
    expect(reportButton).not.toBeNull();
    if (!reportButton) return;
    (reportButton.props.onClick as () => void)();
    await Promise.resolve();
    expect(openedUrls.length).toBe(1);
    expect(openedUrls[0]).toStartWith(PAMU_BUG_REPORT_BASE_URL);
  });
});
