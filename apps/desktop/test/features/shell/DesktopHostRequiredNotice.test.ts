/**
 * Unit tests for the top-level non-desktop host notice screen (`DesktopHostRequiredNotice`).
 * Verifies bilingual zh-CN / en-US rendering, dev command guidance, and zero backend IPC invocations.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { DesktopHostRequiredNotice } from "@/features/shell/lifecycle/DesktopHostRequiredNotice";
import i18n from "@/i18n";

// Renders the notice component under a specific bundled locale.
async function renderNotice(locale: "zh-CN" | "en-US"): Promise<string> {
  await i18n.changeLanguage(locale);
  return renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(DesktopHostRequiredNotice),
    ),
  );
}

afterEach(async () => {
  resetTestTransports();
  await i18n.changeLanguage("zh-CN");
});

describe("DesktopHostRequiredNotice", () => {
  test("renders clear zh-CN and en-US desktop-only notices with mise run tauri:dev guidance and zero IPC", async () => {
    // Fail loudly if rendering the notice attempts any AgentTransport or ShellTransport IPC call.
    installTestTransports({ agent: {}, shell: {} });

    const zhHtml = await renderNotice("zh-CN");
    expect(zhHtml).toContain('data-testid="desktop-host-required-notice"');
    expect(zhHtml).toContain("Pamu");
    expect(zhHtml).toContain("请在 Pamu 桌面应用中运行");
    if (import.meta.env.DEV) {
      expect(zhHtml).toContain("mise run tauri:dev");
    } else {
      expect(zhHtml).not.toContain("mise run tauri:dev");
    }

    const enHtml = await renderNotice("en-US");
    expect(enHtml).toContain('data-testid="desktop-host-required-notice"');
    expect(enHtml).toContain("Pamu");
    expect(enHtml).toContain("Desktop app required");
    if (import.meta.env.DEV) {
      expect(enHtml).toContain("mise run tauri:dev");
    } else {
      expect(enHtml).not.toContain("mise run tauri:dev");
    }
  });
});
