/**
 * Unit and SSR tests for `ProviderCommandLine`, `providerSetupTerminal` request builders,
 * `ProviderStatusLine`, and `ProviderLoginLine` embedded setup terminal integration.
 */
import { afterEach, describe, expect, test } from "bun:test";
import "@/i18n";
import type {
  CliCommandGuidance,
  ProviderInstanceConfig,
  ProviderKind,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  createDefaultProviderConfig,
  PROVIDER_UI_CATALOG,
} from "@/features/providers/providerDescriptorUi";
import { ProviderCommandLine } from "@/features/providers/status/ProviderCommandLine";
import { ProviderLoginLine } from "@/features/providers/status/ProviderLoginLine";
import { ProviderStatusLine } from "@/features/providers/status/ProviderStatusLine";
import { DEFAULT_PROVIDER_CAPABILITIES } from "@/features/providers/status/providerCapabilitiesModel";
import {
  buildGuidanceSetupRequest,
  buildLoginSetupRequest,
  launchSetupTerminal,
} from "@/features/providers/status/providerSetupTerminal";
import type { ProviderInstanceState } from "@/features/providers/status/useProviderInstances";
import i18n from "@/i18n";
import { useSetupTerminalStore } from "@/state";
import { createDefaultBuiltinInstances } from "@/state/settings/desktopSettingsModel";

function makeInstanceState(
  providerKind: ProviderKind,
  overrides?: {
    cliAvailable?: boolean;
    authStatus?: "authenticated" | "unauthenticated" | "unknown";
  },
): ProviderInstanceState {
  const builtins = Object.values(createDefaultBuiltinInstances());
  const builtin = builtins.find((entry) => entry.providerKind === providerKind);
  const instance: ProviderInstanceConfig = builtin ?? {
    ...builtins[0],
    id: providerKind,
    providerKind,
    displayName: PROVIDER_UI_CATALOG[providerKind].id,
    builtinDefault: false,
    config: createDefaultProviderConfig(providerKind),
  };

  const cliAvailable = overrides?.cliAvailable ?? false;
  const authStatus = overrides?.authStatus ?? "unauthenticated";

  return {
    instance,
    meta: PROVIDER_UI_CATALOG[providerKind],
    isProbing: false,
    readiness: {
      kind: cliAvailable ? "ready" : "cli-missing",
      cliAvailable,
      canEnterWorkbench: cliAvailable,
      version: cliAvailable ? "1.0.0" : null,
      executablePath: cliAvailable ? `/usr/local/bin/${providerKind}` : null,
      errorReason: cliAvailable ? null : "not on path",
      diagnostics: [],
      auth: {
        status: authStatus,
        label: null,
        account: null,
        detail: null,
      },
      authMethods: [],
      negotiatedCapabilities: null,
    },
    capabilities: DEFAULT_PROVIDER_CAPABILITIES[providerKind],
    configuredPath: "",
    capabilitiesNegotiated: false,
    isDefault: providerKind === "claude",
  };
}

const CLAUDE_INSTALL_GUIDANCE: CliCommandGuidance = {
  targetId: "claude",
  displayName: "Claude Code",
  action: "install",
  channelKind: "official_shell",
  templateKind: "claude_install_shell",
  prerequisiteTool: null,
  command: "curl -fsSL https://claude.ai/install.sh | bash",
  docsUrl: "https://docs.anthropic.com/en/docs/claude-code/setup",
};

afterEach(() => {
  resetAppStateForTests();
});

describe("ProviderCommandLine and setup terminal wiring", () => {
  test("ProviderCommandLine preserves copy button and only renders run button when onRun is passed", () => {
    const copyOnly = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderCommandLine
          command="claude auth login"
          testIdPrefix="provider-login"
        />
      </I18nextProvider>,
    );
    expect(copyOnly).toContain('data-testid="provider-login-command"');
    expect(copyOnly).toContain('data-testid="provider-login-copy"');
    expect(copyOnly).not.toContain('data-testid="provider-login-run"');

    const withRun = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderCommandLine
          command="claude auth login"
          testIdPrefix="provider-login"
          onRun={() => {}}
        />
      </I18nextProvider>,
    );
    expect(withRun).toContain('data-testid="provider-login-copy"');
    expect(withRun).toContain('data-testid="provider-login-run"');
    expect(withRun).toContain('data-variant="outline"');
    expect(withRun).toContain("bg-surface-recessed");
    expect(withRun).not.toContain('data-variant="secondary"');
  });

  test("buildGuidanceSetupRequest and buildLoginSetupRequest restrict to built-in non-OAuth host-runnable commands", () => {
    const claudeMissing = makeInstanceState("claude", { cliAvailable: false });
    const recheck = () => {};

    const installReq = buildGuidanceSetupRequest({
      active: claudeMissing,
      guidance: CLAUDE_INSTALL_GUIDANCE,
      providerName: "Claude Code",
      hostActionsAvailable: true,
      onExitRecheck: recheck,
    });
    expect(installReq).toEqual({
      provider: "claude",
      action: "install",
      providerName: "Claude Code",
      command: CLAUDE_INSTALL_GUIDANCE.command ?? "",
      label: "Claude Code (install)",
      onExitRecheck: recheck,
    });

    // Host actions unavailable -> null (copy-only fallback).
    expect(
      buildGuidanceSetupRequest({
        active: claudeMissing,
        guidance: CLAUDE_INSTALL_GUIDANCE,
        providerName: "Claude Code",
        hostActionsAvailable: false,
        onExitRecheck: recheck,
      }),
    ).toBeNull();

    // Uninstall guidance is never auto-executed in the setup modal.
    expect(
      buildGuidanceSetupRequest({
        active: claudeMissing,
        guidance: { ...CLAUDE_INSTALL_GUIDANCE, action: "uninstall" },
        providerName: "Claude Code",
        hostActionsAvailable: true,
        onExitRecheck: recheck,
      }),
    ).toBeNull();

    // Custom ACP providers stay copy-only.
    const customAcp = makeInstanceState("acp", { cliAvailable: false });
    expect(
      buildGuidanceSetupRequest({
        active: customAcp,
        guidance: CLAUDE_INSTALL_GUIDANCE,
        providerName: "Custom ACP",
        hostActionsAvailable: true,
        onExitRecheck: recheck,
      }),
    ).toBeNull();

    // Built-in CLI login works for Claude/Codex/OpenCode/Pi, while Antigravity stays inline OAuth.
    const claudeLogin = buildLoginSetupRequest({
      active: makeInstanceState("claude", { cliAvailable: true }),
      providerName: "Claude Code",
      hostActionsAvailable: true,
      onExitRecheck: recheck,
    });
    expect(claudeLogin?.action).toBe("login");
    expect(claudeLogin?.command).toBe("claude auth login");

    expect(
      buildLoginSetupRequest({
        active: makeInstanceState("antigravity", { cliAvailable: true }),
        providerName: "Antigravity",
        hostActionsAvailable: true,
        onExitRecheck: recheck,
      }),
    ).toBeNull();

    if (installReq) {
      launchSetupTerminal(installReq);
      expect(useSetupTerminalStore.getState().request).toEqual(installReq);
    }
  });

  test("ProviderStatusLine and ProviderLoginLine render Run button alongside Copy when handlers are provided", () => {
    const statusMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderStatusLine
          active={makeInstanceState("claude", { cliAvailable: false })}
          hostActionsAvailable
          guidance={CLAUDE_INSTALL_GUIDANCE}
          latestVersion={null}
          onOpenDocs={() => {}}
          onRunGuidance={() => {}}
        />
      </I18nextProvider>,
    );
    expect(statusMarkup).toContain('data-testid="provider-cli-guidance-copy"');
    expect(statusMarkup).toContain('data-testid="provider-cli-guidance-run"');

    const loginMarkup = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <ProviderLoginLine
          active={makeInstanceState("claude", {
            cliAvailable: true,
            authStatus: "unauthenticated",
          })}
          onRunLogin={() => {}}
        />
      </I18nextProvider>,
    );
    expect(loginMarkup).toContain('data-testid="provider-login-copy"');
    expect(loginMarkup).toContain('data-testid="provider-login-run"');
  });
});
