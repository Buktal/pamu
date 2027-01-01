/**
 * Unit tests for the shared Settings dirty-navigation guard on `useNavigationStore`
 * and the shared warning `ConfirmDialog` rendered inside `SettingsView`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { SettingsView } from "@/features/settings/SettingsView";
import i18n from "@/i18n";
import { useNavigationStore } from "@/state";

afterEach(() => {
  resetAppStateForTests();
});

describe("Shared settings dirty-navigation guard on useNavigationStore", () => {
  test("executes navigation immediately when no dirty guards are registered", () => {
    const nav = useNavigationStore.getState();
    nav.setActiveView("settings");
    nav.setSettingsSection("general");

    let navigated = false;
    const allowed = nav.runGuardedSettingsNavigation(() => {
      navigated = true;
      useNavigationStore.getState().setSettingsSection("appearance");
    });

    expect(allowed).toBe(true);
    expect(navigated).toBe(true);
    expect(useNavigationStore.getState().settingsSection).toBe("appearance");
    expect(useNavigationStore.getState().pendingSettingsNavigation).toBeNull();
  });

  test("blocks navigation when dirty, preserves dirty state on cancel, and clears guards + navigates on confirm", () => {
    const nav = useNavigationStore.getState();
    nav.setActiveView("settings");
    nav.setSettingsSection("general");
    nav.setSettingsDirtyGuard("outbound-proxy", true);
    // Duplicate registration is idempotent.
    nav.setSettingsDirtyGuard("outbound-proxy", true);
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([
      "outbound-proxy",
    ]);

    const allowed = useNavigationStore
      .getState()
      .runGuardedSettingsNavigation(() => {
        useNavigationStore.getState().setSettingsSection("appearance");
      });

    expect(allowed).toBe(false);
    expect(useNavigationStore.getState().settingsSection).toBe("general");
    expect(
      useNavigationStore.getState().pendingSettingsNavigation,
    ).not.toBeNull();

    // Clicking "Keep editing" dismisses pending navigation while retaining dirty registration.
    useNavigationStore.getState().cancelPendingSettingsNavigation();
    expect(useNavigationStore.getState().pendingSettingsNavigation).toBeNull();
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([
      "outbound-proxy",
    ]);
    expect(useNavigationStore.getState().settingsSection).toBe("general");

    // Re-triggering navigation and confirming "Discard changes" clears guards and runs callback.
    useNavigationStore.getState().runGuardedSettingsNavigation(() => {
      useNavigationStore.getState().setActiveView("home");
    });
    expect(
      useNavigationStore.getState().pendingSettingsNavigation,
    ).not.toBeNull();

    useNavigationStore.getState().confirmPendingSettingsNavigation();
    expect(useNavigationStore.getState().pendingSettingsNavigation).toBeNull();
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([]);
    expect(useNavigationStore.getState().activeView).toBe("home");
  });

  test("tracks multiple independent guards and allows navigation once all guards clear", () => {
    const nav = useNavigationStore.getState();
    nav.setSettingsDirtyGuard("outbound-proxy", true);
    nav.setSettingsDirtyGuard("provider-detail", true);
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([
      "outbound-proxy",
      "provider-detail",
    ]);

    nav.setSettingsDirtyGuard("outbound-proxy", false);
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([
      "provider-detail",
    ]);

    // Still blocked while provider-detail remains dirty.
    let ran = false;
    expect(
      useNavigationStore.getState().runGuardedSettingsNavigation(() => {
        ran = true;
      }),
    ).toBe(false);
    expect(ran).toBe(false);

    useNavigationStore.getState().cancelPendingSettingsNavigation();
    useNavigationStore
      .getState()
      .setSettingsDirtyGuard("provider-detail", false);
    expect(useNavigationStore.getState().dirtySettingsGuardIds).toEqual([]);

    // Now clean: navigation executes immediately.
    expect(
      useNavigationStore.getState().runGuardedSettingsNavigation(() => {
        ran = true;
      }),
    ).toBe(true);
    expect(ran).toBe(true);
  });

  test("SettingsView renders cleanly for both general and providers sections with the shared guard dialog", async () => {
    await i18n.changeLanguage("en-US");
    useNavigationStore.getState().setActiveView("settings");
    useNavigationStore.getState().setSettingsSection("general");

    const generalHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SettingsView, { section: "general" }),
      ),
    );
    expect(generalHtml).toContain('data-testid="outbound-proxy-setting-row"');
    expect(generalHtml).toContain(
      'data-testid="settings-worktrees-directory-row"',
    );
    expect(generalHtml).not.toContain('data-testid="worktrees-directory-save"');

    const providersHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(SettingsView, {
          section: "providers",
          providersSlot: createElement("div", {
            "data-testid": "mock-providers",
          }),
        }),
      ),
    );
    expect(providersHtml).toContain('data-testid="settings-providers-section"');
    expect(providersHtml).toContain('data-testid="mock-providers"');
  });
});
