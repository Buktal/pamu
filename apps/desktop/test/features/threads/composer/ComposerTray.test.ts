/**
 * Standalone SSR tests for `ComposerTray` verifying that the composer module renders its
 * drop overlay, attachment strip, notice/error rows, Lexical editor, and toolbar cleanly
 * without importing `features/threads`.
 */

import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { ComposerTray } from "@/features/threads/composer/ComposerTray";

describe("ComposerTray", () => {
  test("renders drop overlay, notices, dismissible error row, editor, and unified toolbar standalone", () => {
    const html = renderToStaticMarkup(
      createElement(ComposerTray, {
        editorKey: "tray-test",
        workspacePath: "/repo",
        workspaceAvailable: true,
        providerSettings: {
          provider: "claude",
          instanceId: "claude",
          executablePath: null,
          serverUrl: null,
          providerConfig: null,
        },
        providerLabel: "Claude Code",
        permissionMode: "read_only",
        modelId: null,
        reasoningEffort: null,
        draft: "",
        placeholder: "Ask anything",
        ariaLabel: "Prompt input",
        topNotices: createElement(
          "div",
          { "data-testid": "tray-custom-notice" },
          "Notice",
        ),
        errorMessage: "Validation failed",
        errorTestId: "tray-error",
        onDismissError: () => {},
        attachments: {
          items: [],
          scopeError: null,
          providerWarnings: [],
          isDragOver: true,
          handlePickAttachments: () => {},
          removeAttachment: () => {},
          retryAttachment: () => {},
          dismissError: () => {},
        },
        submitControl: createElement("button", { type: "button" }, "Send"),
        onDraftChange: () => {},
        onSubmit: () => {},
        onPermissionModeChange: () => {},
        onExecutionSettingsChange: () => {},
      }),
    );

    expect(html).toContain('data-testid="composer-drop-overlay"');
    expect(html).toContain('data-testid="tray-custom-notice"');
    expect(html).toContain('data-testid="tray-error"');
    expect(html).toContain("Validation failed");
    expect(html).toContain('data-testid="composer-lexical-input"');
    expect(html).toContain('data-testid="composer-toolbar"');
    expect(html).toContain('data-testid="composer-plus-menu-trigger"');
    expect(html).not.toContain('data-testid="full-access-warning-banner"');
  });

  test("renders a persistent high-visibility warning banner strictly when full_access is active", async () => {
    const { I18nextProvider } = await import("react-i18next");
    const { default: i18n } = await import("@/i18n");
    const renderMode = (
      mode: "read_only" | "ask" | "auto_edit" | "full_access",
    ) =>
      renderToStaticMarkup(
        createElement(
          I18nextProvider,
          { i18n },
          createElement(ComposerTray, {
            editorKey: `tray-perm-${mode}`,
            workspacePath: "/repo",
            workspaceAvailable: true,
            providerSettings: {
              provider: "claude",
              instanceId: "claude",
              executablePath: null,
              serverUrl: null,
              providerConfig: null,
            },
            providerLabel: "Claude Code",
            permissionMode: mode,
            modelId: null,
            reasoningEffort: null,
            draft: "",
            placeholder: "Ask anything",
            ariaLabel: "Prompt input",
            submitControl: createElement("button", { type: "button" }, "Send"),
            onDraftChange: () => {},
            onSubmit: () => {},
            onPermissionModeChange: () => {},
            onExecutionSettingsChange: () => {},
          }),
        ),
      );

    for (const safeMode of ["read_only", "ask", "auto_edit"] as const) {
      expect(renderMode(safeMode)).not.toContain(
        'data-testid="full-access-warning-banner"',
      );
    }

    const fullAccessHtml = renderMode("full_access");
    expect(fullAccessHtml).toContain(
      'data-testid="full-access-warning-banner"',
    );
    expect(fullAccessHtml).toContain('role="alert"');
    expect(fullAccessHtml).toContain("bg-destructive-surface");
    expect(fullAccessHtml).toContain("text-destructive-surface-foreground");
    expect(fullAccessHtml).toContain('data-full-access-active="true"');
    expect(
      i18n.t("permission.fullAccessActiveBanner", { lng: "en-US" }),
    ).toMatch(/approvals.*command rules/i);
    expect(
      i18n.t("permission.fullAccessActiveBanner", { lng: "zh-CN" }),
    ).toContain("命令规则");
  });
});
