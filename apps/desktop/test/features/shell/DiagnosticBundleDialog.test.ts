/**
 * Tests for the Diagnostic Bundle preview-before-export flow:
 * controller lifecycle (preview -> tab switch -> confirm save / cancel / error),
 * 10 MiB truncation notice rendering, excluded stores disclosure, preview transport interceptors,
 * and zh-CN / en-US bilingual rendering.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  DIAGNOSTIC_BUNDLE_MAX_BYTES,
  type DiagnosticBundleExportResult,
  type DiagnosticBundlePreview,
} from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { exportDiagnosticBundle, previewDiagnosticBundle } from "@/agent/shell";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { DiagnosticBundleDialogBody } from "@/features/shell/diagnostics/DiagnosticBundleDialog";
import {
  countTotalRedactions,
  createDiagnosticBundleController,
  type DiagnosticBundleDialogState,
} from "@/features/shell/diagnostics/diagnosticBundleModel";
import i18n from "@/i18n";
import { useDialogStore } from "@/state";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "../../support/transportHarness";

// Builds a synthetic DiagnosticBundlePreview fixture for UI and controller tests.
function makePreview(
  overrides: Partial<DiagnosticBundlePreview> = {},
): DiagnosticBundlePreview {
  return {
    schemaVersion: 1,
    generatedAtMs: 1_764_315_900_000,
    appVersion: "0.1.0",
    runId: "run-test-001",
    suggestedFileName: "pamu-diagnostics-v0.1.0-20251128-074500Z.zip",
    maxBytes: DIAGNOSTIC_BUNDLE_MAX_BYTES,
    totalCompressedBytes: 4_096,
    totalUncompressedBytes: 12_288,
    truncated: false,
    includedEvents: 42,
    omittedEvents: 0,
    includedErrorWarnEvents: 3,
    omittedErrorWarnEvents: 0,
    includedTimeRange: {
      startMs: 1_764_310_000_000,
      endMs: 1_764_315_900_000,
    },
    files: [
      {
        path: "manifest.json",
        uncompressedBytes: 1024,
        compressedBytes: 420,
      },
      {
        path: "logs/pamu.jsonl",
        uncompressedBytes: 11_264,
        compressedBytes: 3_676,
      },
    ],
    excludedStores: [
      "secrets/",
      "agent.sqlite3*",
      "workspace source code",
      "terminal scrollback",
    ],
    redactionSummary: {
      secretReplacements: 4,
      homePathReplacements: 7,
      workspacePathReplacements: 5,
      sensitiveFieldReplacements: 2,
      rules: ["transient-secret-store-values"],
    },
    excerpts: [
      {
        path: "manifest.json",
        content: '{"schemaVersion":1,"truncated":false}',
        truncated: false,
        totalBytes: 37,
      },
      {
        path: "logs/pamu.jsonl",
        content:
          '{"level":"ERROR","summary":"api_key=[REDACTED] in <workspace-1>","max_tokens":4096}',
        truncated: true,
        totalBytes: 11_264,
      },
    ],
    ...overrides,
  };
}

// Renders `DiagnosticBundleDialogBody` to static HTML under the specified locale.
async function renderBody(
  state: DiagnosticBundleDialogState,
  locale: "zh-CN" | "en-US" = "zh-CN",
  onReportIssue: (() => void) | undefined = () => {},
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(DiagnosticBundleDialogBody, {
        state,
        onRefresh: () => {},
        onSelectExcerpt: () => {},
        onReportIssue,
      }),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  useDialogStore.setState({ diagnosticBundleOpen: false, aboutOpen: false });
  await i18n.changeLanguage("zh-CN");
});

describe("diagnostic bundle shell transport seam", () => {
  test("routes preview and export commands through ShellTransport and propagates CommandFailure", async () => {
    const customPreview = makePreview({ truncated: true, omittedEvents: 15 });
    const customExport: DiagnosticBundleExportResult = {
      saved: true,
      filePath: "C:\\Users\\Demo\\Desktop\\pamu-diagnostics.zip",
      bytesWritten: 8_192,
      truncated: true,
      includedEvents: 42,
      omittedEvents: 15,
    };
    let shouldFailExport = false;
    installTestTransports({
      shell: {
        previewDiagnosticBundle: async () => customPreview,
        exportDiagnosticBundle: async () => {
          if (shouldFailExport) {
            throw createCommandFailure(
              "diagnostic_bundle_failed",
              "Failed to write diagnostic bundle",
              "PAMU-DIAG-1",
            );
          }
          return customExport;
        },
      },
    });

    expect(await previewDiagnosticBundle()).toEqual(customPreview);
    expect(await exportDiagnosticBundle()).toEqual(customExport);

    shouldFailExport = true;
    await expect(exportDiagnosticBundle()).rejects.toMatchObject({
      code: "diagnostic_bundle_failed",
      errorId: "PAMU-DIAG-1",
    });
  });
});

describe("createDiagnosticBundleController", () => {
  test("handles preview -> excerpt tab switch -> confirm save, cancel, and error flows", async () => {
    const preview = makePreview();
    let exportImpl: () => Promise<DiagnosticBundleExportResult> = async () => ({
      saved: true,
      filePath: "/tmp/pamu-diagnostics.zip",
      bytesWritten: 4_096,
      truncated: false,
      includedEvents: 42,
      omittedEvents: 0,
    });

    const controller = createDiagnosticBundleController({
      loadPreview: async () => preview,
      exportBundle: () => exportImpl(),
    });

    expect(await controller.loadPreview()).toEqual(preview);
    expect(controller.getState().loading).toBe(false);
    expect(controller.getState().activeExcerptPath).toBe("manifest.json");
    expect(countTotalRedactions(preview)).toBe(18);

    // Switch active excerpt tab to logs/pamu.jsonl.
    controller.selectExcerpt("logs/pamu.jsonl");
    expect(controller.getState().activeExcerptPath).toBe("logs/pamu.jsonl");

    // 1. Successful offline export.
    const saved = await controller.confirmExport();
    expect(saved).not.toBeNull();
    expect(saved?.saved).toBe(true);
    if (saved) {
      expect(controller.getState().exportPhase).toEqual({
        kind: "saved",
        result: saved,
      });
    }

    // 2. Cancelled native save dialog.
    exportImpl = async () => ({
      saved: false,
      filePath: null,
      bytesWritten: 0,
      truncated: false,
      includedEvents: 42,
      omittedEvents: 0,
    });
    const cancelled = await controller.confirmExport();
    expect(cancelled?.saved).toBe(false);
    expect(controller.getState().exportPhase).toEqual({ kind: "cancelled" });

    // 3. Host write error surfaces controlled message.
    exportImpl = async () => {
      throw new Error("无法将诊断包写入所选位置\n错误编号：test-err-1");
    };
    const failed = await controller.confirmExport();
    expect(failed).toBeNull();
    expect(controller.getState().exportPhase).toEqual({
      kind: "error",
      message: "无法将诊断包写入所选位置\n错误编号：test-err-1",
    });
  });

  test("captures preview load failure cleanly", async () => {
    const controller = createDiagnosticBundleController({
      loadPreview: async () => {
        throw new Error("读取本地诊断日志失败");
      },
      exportBundle: async () => {
        throw new Error("should not be called");
      },
    });

    expect(await controller.loadPreview()).toBeNull();
    expect(controller.getState().loading).toBe(false);
    expect(controller.getState().preview).toBeNull();
    expect(controller.getState().loadError).toBe("读取本地诊断日志失败");
    // Export is blocked while preview is absent.
    expect(await controller.confirmExport()).toBeNull();
  });
});

describe("DiagnosticBundleDialogBody bilingual rendering", () => {
  test("renders excluded stores, truncation warning, excerpt, and saved/cancelled/error feedback in zh-CN and en-US", async () => {
    const truncatedPreview = makePreview({
      truncated: true,
      omittedEvents: 120,
      totalCompressedBytes: 9_800_000,
    });

    const zhHtml = await renderBody(
      {
        loading: false,
        preview: truncatedPreview,
        loadError: null,
        activeExcerptPath: "logs/pamu.jsonl",
        exportPhase: {
          kind: "saved",
          result: {
            saved: true,
            filePath: "~/Desktop/pamu-diagnostics.zip",
            bytesWritten: 9_800_000,
            truncated: true,
            includedEvents: 42,
            omittedEvents: 120,
          },
        },
      },
      "zh-CN",
    );
    expect(zhHtml).toContain("secrets/");
    expect(zhHtml).toContain("agent.sqlite3*");
    expect(zhHtml).toContain("diagnostic-bundle-truncated-notice");
    expect(zhHtml).toContain("120");
    expect(zhHtml).toContain("max_tokens");
    expect(zhHtml).toContain("diagnostic-bundle-export-saved");
    expect(zhHtml).toContain("~/Desktop/pamu-diagnostics.zip");
    expect(zhHtml).toContain("diagnostic-bundle-report-issue-button");
    expect(zhHtml).toContain("前往 GitHub 反馈问题");
    expect(zhHtml).toContain(".zip");

    const enSavedHtml = await renderBody(
      {
        loading: false,
        preview: truncatedPreview,
        loadError: null,
        activeExcerptPath: "manifest.json",
        exportPhase: {
          kind: "saved",
          result: {
            saved: true,
            filePath: "~/Desktop/pamu-diagnostics.zip",
            bytesWritten: 4_096,
            truncated: false,
            includedEvents: 42,
            omittedEvents: 0,
          },
        },
      },
      "en-US",
    );
    expect(enSavedHtml).toContain("diagnostic-bundle-report-issue-button");
    expect(enSavedHtml).toContain("Report issue on GitHub");
    expect(enSavedHtml).toContain("drag and drop the saved .zip file");

    const enCancelledHtml = await renderBody(
      {
        loading: false,
        preview: truncatedPreview,
        loadError: null,
        activeExcerptPath: "manifest.json",
        exportPhase: { kind: "cancelled" },
      },
      "en-US",
    );
    expect(enCancelledHtml).toContain("10 MiB limit reached");
    expect(enCancelledHtml).toContain("diagnostic-bundle-export-cancelled");
    expect(enCancelledHtml).toContain("Save cancelled");

    const enErrorHtml = await renderBody(
      {
        loading: false,
        preview: truncatedPreview,
        loadError: null,
        activeExcerptPath: "manifest.json",
        exportPhase: { kind: "error", message: "Permission denied" },
      },
      "en-US",
    );
    expect(enErrorHtml).toContain("diagnostic-bundle-export-error");
    expect(enErrorHtml).toContain("Permission denied");

    // 2 excerpts use SegmentedControl (toggle-group); >7 excerpts switch to Base UI Tabs; loading uses EmptyState.
    expect(zhHtml).toContain('data-slot="toggle-group"');

    const manyExcerptsPreview = makePreview({
      excerpts: Array.from({ length: 8 }, (_, idx) => ({
        path: `logs/part-${idx + 1}.jsonl`,
        content: `{"part":${idx + 1}}`,
        truncated: false,
        totalBytes: 16,
      })),
    });
    const manyExcerptsHtml = await renderBody(
      {
        loading: false,
        preview: manyExcerptsPreview,
        loadError: null,
        activeExcerptPath: "logs/part-1.jsonl",
        exportPhase: { kind: "idle" },
      },
      "en-US",
    );
    expect(manyExcerptsHtml).toContain('data-slot="tabs"');
    expect(manyExcerptsHtml).toContain("logs/part-8.jsonl");

    const loadingHtml = await renderBody(
      {
        loading: true,
        preview: null,
        loadError: null,
        activeExcerptPath: null,
        exportPhase: { kind: "idle" },
      },
      "en-US",
    );
    expect(loadingHtml).toContain('data-testid="diagnostic-bundle-loading"');
    expect(loadingHtml).toContain('data-slot="empty"');
  });

  test("settings sidebar search locates About section via diagnostic bundle keywords", () => {
    const zhHits = filterSettingsNavItems("诊断包", (key) => i18n.t(key));
    expect(zhHits.map((item) => item.id)).toContain("about");

    const enHits = filterSettingsNavItems("bundle", (key) => i18n.t(key));
    expect(enHits.map((item) => item.id)).toContain("about");
  });
});
