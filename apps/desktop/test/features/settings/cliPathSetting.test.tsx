/**
 * Frontend unit tests for Settings -> General -> Command line (pamu) user-level PATH setup:
 * healthy flat rendering (zero diagnostic dumps, outline action button), conflict warning alert,
 * Unix missing-PATH copyable hint, external-managed state, and bilingual Settings sidebar search.
 */

import { afterEach, describe, expect, test } from "bun:test";
import type { CliPathStatus } from "@pamu/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CliPathSettingRowView } from "@/features/settings/general/CliPathSettingRow";
import { filterSettingsNavItems } from "@/features/settings/SettingsSidebar";
import i18n from "@/i18n";

function makeStatus(overrides: Partial<CliPathStatus> = {}): CliPathStatus {
  return {
    state: "not_installed",
    entryPath: "/home/dev/.local/bin/pamu",
    targetExecutable: "/opt/pamu/pamu",
    onPath: false,
    conflictPath: null,
    portableMcpReady: false,
    shellPathHint: null,
    ...overrides,
  };
}

function renderRow(node: React.ReactElement): string {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <TooltipProvider>{node}</TooltipProvider>
      </I18nextProvider>
    </QueryClientProvider>,
  );
}

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

describe("Settings -> General -> Command line (pamu)", () => {
  test("matches bilingual Settings sidebar search for CLI and PATH keywords", async () => {
    await i18n.changeLanguage("zh-CN");
    expect(
      filterSettingsNavItems("命令行", (key) => i18n.t(key)).some(
        (item) => item.id === "general",
      ),
    ).toBe(true);
    expect(
      filterSettingsNavItems("PATH", (key) => i18n.t(key)).some(
        (item) => item.id === "general",
      ),
    ).toBe(true);

    await i18n.changeLanguage("en-US");
    expect(
      filterSettingsNavItems("command line", (key) => i18n.t(key)).some(
        (item) => item.id === "general",
      ),
    ).toBe(true);
  });

  test("renders clean healthy managed and not-installed states with zero internal path noise", async () => {
    await i18n.changeLanguage("en-US");
    const notInstalledHtml = renderRow(
      <CliPathSettingRowView
        status={makeStatus({ state: "not_installed" })}
        loading={false}
        busy={false}
        notice={null}
        error={null}
        onInstall={async () => {}}
        onUninstall={async () => {}}
        onRetry={() => {}}
      />,
    );
    expect(notInstalledHtml).toContain('data-testid="cli-path-install-button"');
    expect(notInstalledHtml).toContain("Install to PATH");
    expect(notInstalledHtml).not.toContain("/opt/pamu/pamu");
    expect(notInstalledHtml).not.toContain(
      'data-testid="cli-path-conflict-alert"',
    );
    expect(notInstalledHtml).not.toContain(
      'data-testid="cli-path-shell-hint-alert"',
    );

    const healthyManagedHtml = renderRow(
      <CliPathSettingRowView
        status={makeStatus({
          state: "installed_managed",
          onPath: true,
          portableMcpReady: true,
        })}
        loading={false}
        busy={false}
        notice="installed"
        error={null}
        onInstall={async () => {}}
        onUninstall={async () => {}}
        onRetry={() => {}}
      />,
    );
    expect(healthyManagedHtml).toContain(
      'data-testid="cli-path-uninstall-button"',
    );
    expect(healthyManagedHtml).toContain("Remove from PATH");
    expect(healthyManagedHtml).toContain('data-testid="cli-path-notice"');
    expect(healthyManagedHtml).not.toContain("/home/dev/.local/bin/pamu");
    expect(healthyManagedHtml).not.toContain(
      'data-testid="cli-path-conflict-alert"',
    );
  });

  test("surfaces external shadowing conflict warning, Unix shell PATH hint, and externally managed label", async () => {
    await i18n.changeLanguage("zh-CN");
    const conflictHtml = renderRow(
      <CliPathSettingRowView
        status={makeStatus({
          state: "installed_managed",
          onPath: true,
          conflictPath: "/usr/local/bin/pamu",
          portableMcpReady: false,
        })}
        loading={false}
        busy={false}
        notice={null}
        error={null}
        onInstall={async () => {}}
        onUninstall={async () => {}}
        onRetry={() => {}}
      />,
    );
    expect(conflictHtml).toContain('data-testid="cli-path-conflict-alert"');
    expect(conflictHtml).toContain("/usr/local/bin/pamu");

    const localBin = ".local/bin";
    const shellHintHtml = renderRow(
      <CliPathSettingRowView
        status={makeStatus({
          state: "installed_managed",
          onPath: false,
          portableMcpReady: false,
          shellPathHint: `export PATH="$HOME/${localBin}:$PATH"`,
        })}
        loading={false}
        busy={false}
        notice={null}
        error={null}
        onInstall={async () => {}}
        onUninstall={async () => {}}
        onRetry={() => {}}
      />,
    );
    expect(shellHintHtml).toContain('data-testid="cli-path-shell-hint-alert"');
    expect(shellHintHtml).toContain('data-testid="cli-path-copy-hint-button"');
    expect(shellHintHtml).toContain("export PATH=");

    const externalHtml = renderRow(
      <CliPathSettingRowView
        status={makeStatus({
          state: "installed_external",
          onPath: true,
          portableMcpReady: true,
        })}
        loading={false}
        busy={false}
        notice={null}
        error={null}
        onInstall={async () => {}}
        onUninstall={async () => {}}
        onRetry={() => {}}
      />,
    );
    expect(externalHtml).toContain('data-testid="cli-path-external-label"');
    expect(externalHtml).not.toContain(
      'data-testid="cli-path-uninstall-button"',
    );
  });
});
