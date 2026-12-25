/**
 * Tests for direct offline Diagnostic Bundle export:
 * controller lifecycle (confirm save / cancel / error), included/excluded inventory disclosure,
 * 10 MiB truncation feedback, shell transport propagation, and zh-CN / en-US bilingual rendering.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { DiagnosticBundleExportResult } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createCommandFailure,
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { exportDiagnosticBundle } from "@/agent/shell";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import { DiagnosticBundleDialogBody } from "@/features/shell/diagnostics/DiagnosticBundleDialog";
import {
  createDiagnosticBundleController,
  type DiagnosticBundleDialogState,
} from "@/features/shell/diagnostics/diagnosticBundleModel";
import i18n from "@/i18n";
import { useDialogStore } from "@/state";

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
  test("routes direct export command through ShellTransport and propagates CommandFailure", async () => {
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

    expect(await exportDiagnosticBundle()).toEqual(customExport);

    shouldFailExport = true;
    await expect(exportDiagnosticBundle()).rejects.toMatchObject({
      code: "diagnostic_bundle_failed",
      errorId: "PAMU-DIAG-1",
    });
  });
});

describe("createDiagnosticBundleController", () => {
  test("handles direct export save, cancel, error, and reset flows without any preview step", async () => {
    let exportImpl: () => Promise<DiagnosticBundleExportResult> = async () => ({
      saved: true,
      filePath: "/tmp/pamu-diagnostics.zip",
      bytesWritten: 4_096,
      truncated: false,
      includedEvents: 42,
      omittedEvents: 0,
    });

    installTestTransports({
      shell: {
        exportDiagnosticBundle: () => exportImpl(),
      },
    });
    const controller = createDiagnosticBundleController();

    expect(controller.getState().exportPhase).toEqual({ kind: "idle" });

    // 1. Successful offline export.
    const saved = await controller.confirmExport();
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
      includedEvents: 0,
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

    controller.reset();
    expect(controller.getState().exportPhase).toEqual({ kind: "idle" });
  });
});

describe("DiagnosticBundleDialogBody bilingual rendering", () => {
  test("renders included whitelist, excluded stores, truncation notice, and saved/cancelled/error feedback in zh-CN and en-US", async () => {
    const zhHtml = await renderBody(
      {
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
    for (const label of [
      "清单与截断说明",
      "运行环境摘要",
      "脱敏设置",
      "脱敏智能体配置",
      "脱敏扩展服务配置",
      "近期运行日志",
    ]) {
      expect(zhHtml).toContain(label);
    }
    expect(zhHtml).toContain("保存的凭据");
    expect(zhHtml).toContain("本地对话数据库");
    expect(zhHtml).not.toContain("secrets.enc");
    expect(zhHtml).not.toContain("agent.sqlite3*");
    expect(zhHtml).toContain("项目源码");
    expect(zhHtml).toContain("终端输出");
    expect(zhHtml).not.toContain("workspace source code");
    expect(zhHtml).not.toContain("terminal scrollback");
    expect(zhHtml).toContain("diagnostic-bundle-truncated-notice");
    expect(zhHtml).toContain("120");
    expect(zhHtml).toContain("diagnostic-bundle-export-saved");
    expect(zhHtml).toContain("~/Desktop/pamu-diagnostics.zip");
    expect(zhHtml).toContain("diagnostic-bundle-report-issue-button");
    expect(zhHtml).toContain("前往 GitHub 反馈问题");

    const enSavedHtml = await renderBody(
      {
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
    for (const store of [
      "saved credentials",
      "local chat database",
      "workspace source code",
      "terminal scrollback",
    ]) {
      expect(enSavedHtml).toContain(store);
    }
    expect(enSavedHtml).not.toContain("diagnostic-bundle-truncated-notice");

    const enCancelledHtml = await renderBody(
      { exportPhase: { kind: "cancelled" } },
      "en-US",
    );
    expect(enCancelledHtml).toContain("diagnostic-bundle-export-cancelled");
    expect(enCancelledHtml).toContain("Save cancelled");

    const enErrorHtml = await renderBody(
      { exportPhase: { kind: "error", message: "Permission denied" } },
      "en-US",
    );
    expect(enErrorHtml).toContain("diagnostic-bundle-export-error");
    expect(enErrorHtml).toContain("Permission denied");
  });

  test("settings sidebar search locates About section via diagnostic bundle keywords", () => {
    const zhHits = filterSettingsNavItems("诊断包", (key) => i18n.t(key));
    expect(zhHits.map((item) => item.id)).toContain("about");

    const enHits = filterSettingsNavItems("bundle", (key) => i18n.t(key));
    expect(enHits.map((item) => item.id)).toContain("about");
  });
});
