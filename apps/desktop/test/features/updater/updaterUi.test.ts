/**
 * Static-markup UI tests for the TitleBar update pill (`UpdateStatusButtonView`)
 * and `UpdateStatusDialogBody` across all updater lifecycle phases:
 * available, downloading (with progress), downloaded, safe-exit confirmation,
 * settling/installing, error with Pamu Error ID & retry, and Linux `.deb` fallback.
 */
import { describe, expect, test } from "bun:test";
import type { DesktopUpdateState, DesktopUpdateStatus } from "@pamu/contracts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { Dialog } from "@/components/ui/dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { UpdateStatusButtonView } from "@/features/updater/UpdateStatusButton";
import { UpdateStatusDialogBody } from "@/features/updater/UpdateStatusDialog";
import { extractUpdateDialogReleaseNotes } from "@/features/updater/updaterFormat";
import type { PendingUpdateInstallConfirmation } from "@/features/updater/updaterStore";
import i18n from "@/i18n";

// Builds a baseline DesktopUpdateState snapshot for deterministic UI view tests.
function makeState(
  overrides: Partial<DesktopUpdateState> = {},
): DesktopUpdateState {
  return {
    status: "idle",
    currentVersion: "0.1.0",
    availableVersion: null,
    downloadedVersion: null,
    releaseNotes: null,
    releaseDate: null,
    downloadUrl: null,
    inAppUpdateSupported: true,
    packagingKind: "nsis",
    checkedAt: null,
    downloadProgress: null,
    message: null,
    errorContext: null,
    errorId: null,
    canRetry: false,
    endpointOverridden: false,
    ...overrides,
  };
}

// Renders a React element under I18nextProvider, Dialog root context, and TooltipProvider in the requested locale.
async function renderInLocale(
  locale: "zh-CN" | "en-US",
  node: ReturnType<typeof createElement>,
): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(
        TooltipProvider,
        { delay: 0 },
        createElement(Dialog, { open: true }, node),
      ),
    ),
  );
}

describe("UpdateStatusButtonView visibility and labels", () => {
  test("stays completely hidden on idle, checking, up-to-date, disabled, preparing, installing, and error", async () => {
    const hiddenStatuses: DesktopUpdateStatus[] = [
      "idle",
      "checking",
      "up-to-date",
      "disabled",
      "preparing",
      "installing",
      "error",
    ];
    for (const status of hiddenStatuses) {
      const html = await renderInLocale(
        "zh-CN",
        createElement(UpdateStatusButtonView, {
          state: makeState({ status }),
          onOpenDialog: () => {},
        }),
      );
      expect(html).toBe("");
    }
  });

  test("renders compact pill on available, downloading (with percent), and downloaded states", async () => {
    const availableHtml = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusButtonView, {
        state: makeState({
          status: "available",
          availableVersion: "0.2.0",
        }),
        onOpenDialog: () => {},
      }),
    );
    expect(availableHtml).toContain("titlebar-update-pill");
    expect(availableHtml).toContain("发现更新");

    const downloadingHtml = await renderInLocale(
      "en-US",
      createElement(UpdateStatusButtonView, {
        state: makeState({
          status: "downloading",
          availableVersion: "0.2.0",
          downloadProgress: {
            downloadedBytes: 24 * 1024 * 1024,
            totalBytes: 48 * 1024 * 1024,
            percent: 50,
          },
        }),
        onOpenDialog: () => {},
      }),
    );
    expect(downloadingHtml).toContain("titlebar-update-pill");
    expect(downloadingHtml).toContain("50%");
    expect(downloadingHtml).toContain("animate-spin");

    const downloadedHtml = await renderInLocale(
      "en-US",
      createElement(UpdateStatusButtonView, {
        state: makeState({
          status: "downloaded",
          availableVersion: "0.2.0",
          downloadedVersion: "0.2.0",
        }),
        onOpenDialog: () => {},
      }),
    );
    expect(downloadedHtml).toContain("titlebar-update-pill");
    expect(downloadedHtml).toContain("Update ready");
  });
});

describe("UpdateStatusDialogBody phases and safe-exit handoff", () => {
  const noop = () => {};
  const noopUrl = (_url: string) => {};

  test("renders version header, release date, sanitized Markdown release notes, and manual Download CTA on available", async () => {
    const html = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "available",
          currentVersion: "0.1.0",
          availableVersion: "0.2.0",
          releaseDate: "2026-11-28T00:00:00Z",
          releaseNotes:
            "### 更新亮点\n- 新增签名自动更新\n- 查看 [发布说明](https://github.com/Buktal/pamu/releases/tag/v0.2.0)\n<script>alert(1)</script>",
          packagingKind: "nsis",
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(html).toContain("v0.1.0");
    expect(html).toContain("v0.2.0");
    expect(html).toContain("NSIS");
    expect(html).toContain("更新亮点");
    expect(html).toContain("新增签名自动更新");
    expect(html).toContain("下载更新");
    expect(html).not.toContain("<script>");
  });

  test("renders live progress bar with MB transferred/total and percent during downloading", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "downloading",
          availableVersion: "0.2.0",
          downloadProgress: {
            downloadedBytes: 15 * 1024 * 1024,
            totalBytes: 60 * 1024 * 1024,
            percent: 25,
          },
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(html).toContain("update-dialog-progress");
    expect(html).toContain("15.0 MB / 60.0 MB (25%)");
    expect(html).toContain('aria-valuenow="25"');
  });

  test("renders Restart & Install CTA when downloaded, and safe-exit confirmation listing active turns and pending approvals", async () => {
    const readyHtml = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "downloaded",
          availableVersion: "0.2.0",
          downloadedVersion: "0.2.0",
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(readyHtml).toContain("重启并安装更新");

    const confirmation: PendingUpdateInstallConfirmation = {
      activeTurns: 1,
      pendingApprovals: 1,
      summary: {
        shuttingDown: false,
        activeTurns: [
          {
            threadId: "th-1",
            threadTitle: "Build release workflow",
            provider: "claude",
            turnId: "turn-1",
            status: "running",
            pendingRequests: 1,
          },
        ],
        pendingInteractions: [
          {
            threadId: "th-1",
            threadTitle: "Build release workflow",
            turnId: "turn-1",
            requestId: "req-1",
            kind: "approval",
            summary: "Write .github/workflows/release.yml",
          },
        ],
        activeGitDeliveries: [],
        activeCompactions: [],

        activeWorktreeCreations: [],
        activeCheckpointRestores: [],
        activeTerminals: [],
        activeLocalGitWrites: [],
        activeMcpToolCalls: [],
        activeInstallerTasks: [],
        activeMcpServers: 0,
      },
    };
    const confirmHtml = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "downloaded",
          availableVersion: "0.2.0",
          downloadedVersion: "0.2.0",
        }),
        actionPending: false,
        pendingInstallConfirmation: confirmation,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(confirmHtml).toContain("update-dialog-exit-confirm");
    expect(confirmHtml).toContain("Build release workflow");
    expect(confirmHtml).toContain("Write .github/workflows/release.yml");
    expect(confirmHtml).toContain("确认重启并安装");
  });

  test("renders error banner with Pamu Error ID and retry CTA on verify/download error, and external download fallback on Linux .deb", async () => {
    const errorHtml = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "available",
          availableVersion: "0.2.0",
          errorContext: "verify",
          errorId: "PAMU-SIG-7788",
          message: "Ed25519 signature verification failed",
          canRetry: true,
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(errorHtml).toContain("update-dialog-error");
    expect(errorHtml).toContain("update-dialog-error-report-issue");
    expect(errorHtml).toContain("Report issue");
    expect(errorHtml).toContain("PAMU-SIG-7788");
    expect(errorHtml).toContain("Ed25519 signature verification failed");
    expect(errorHtml).toContain("Retry download");

    const debHtml = await renderInLocale(
      "zh-CN",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "available",
          availableVersion: "0.2.0",
          inAppUpdateSupported: false,
          packagingKind: "deb",
          downloadUrl: "https://github.com/Buktal/pamu/releases/tag/v0.2.0",
          releaseNotes: "- Ubuntu .deb package available",
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );
    expect(debHtml).toContain("update-dialog-manual-download");
    expect(debHtml).toContain("DEB");
    expect(debHtml).toContain("前往下载安装包");
    expect(debHtml).not.toContain("重启并安装更新");
  });

  test("truncates release notes before <details> inside UpdateStatusDialogBody", async () => {
    const html = await renderInLocale(
      "en-US",
      createElement(UpdateStatusDialogBody, {
        state: makeState({
          status: "available",
          currentVersion: "0.1.0",
          availableVersion: "0.1.1",
          releaseNotes:
            "**v0.1.1** · 2 changes\n\n### Highlights\n- Improved auto-update reliability\n\n<details>\n<summary>Full changelog</summary>\n\n- Internal chore commit abc1234\n</details>",
        }),
        actionPending: false,
        pendingInstallConfirmation: null,
        onClose: noop,
        onCheckForUpdates: noop,
        onDownloadUpdate: noop,
        onRequestInstall: noop,
        onConfirmInstall: noop,
        onCancelConfirmation: noop,
        onOpenExternalUrl: noopUrl,
        onReportUpdateError: noop,
      }),
    );

    expect(html).toContain("Highlights");
    expect(html).toContain("Improved auto-update reliability");
    expect(html).not.toContain("Full changelog");
    expect(html).not.toContain("abc1234");
  });
});

describe("extractUpdateDialogReleaseNotes", () => {
  test("truncates markdown before the first <details> tag case-insensitively and trims whitespace", () => {
    expect(
      extractUpdateDialogReleaseNotes(
        "  ### Highlights\n- Faster startup  \n\n<DETAILS open>\n<summary>Full changelog</summary>\n- commit 1\n</DETAILS>",
      ),
    ).toBe("### Highlights\n- Faster startup");
  });

  test("falls back to trimmed full notes when <details> is absent or nothing precedes it", () => {
    expect(extractUpdateDialogReleaseNotes(null)).toBe("");
    expect(extractUpdateDialogReleaseNotes(undefined)).toBe("");
    expect(extractUpdateDialogReleaseNotes("   \n  ")).toBe("");
    expect(
      extractUpdateDialogReleaseNotes("  - Fixed dark mode contrast  \n"),
    ).toBe("- Fixed dark mode contrast");
    expect(
      extractUpdateDialogReleaseNotes(
        "  <details><summary>Changelog</summary>\n- only details\n</details>  ",
      ),
    ).toBe("<details><summary>Changelog</summary>\n- only details\n</details>");
  });
});
