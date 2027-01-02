/**
 * Localizes backend English probe diagnostics, auth labels/details, and unavailability reasons into
 * plain Layer-B copy in the active UI locale so `zh-CN` never surfaces raw English runtime strings.
 * Mirrors backend strings emitted by:
 * - `core/platform/src/process.rs`
 * - `core/platform/src/process_tree.rs`
 * - `core/adapters/acp/src/ephemeral.rs`
 * - `core/adapters/acp/src/flavor.rs`
 * - `core/adapters/antigravity/src/auth.rs`
 * - `core/adapters/antigravity/src/discovery.rs`
 * - `core/adapters/claude/src/lib.rs`
 * - `core/adapters/claude/src/probe.rs`
 * - `core/adapters/codex/src/home.rs`
 * - `core/adapters/opencode/src/http.rs`
 * - `core/adapters/opencode/src/local_server.rs`
 * - `core/adapters/pi/src/launch_args.rs`
 * - `core/adapters/support/src/stdio.rs`
 * - `apps/desktop/src-tauri/src/commands/providers/marketplace.rs`
 */

import type { ProviderDiagnosticItem } from "@pamu/contracts";
import type { TFunction } from "i18next";
import type { TranslationKey } from "@/i18n";
import { stripWindowsVerbatimPrefix } from "@/lib/executionRoot";

const AUTH_DETAIL_KEYS: Readonly<Record<string, TranslationKey>> = {
  "CLI is ready; confirm sign-in or configure credentials":
    "provider.authDetailAcpUnknown",
  "CLI is ready; configure the required environment variable credentials":
    "provider.authDetailAcpEnvRequired",
  "Configure a Gemini API key": "provider.authDetailAgyApiKey",
  "Configure an API key or GCP project and location":
    "provider.authDetailAgyApiKeyOrGcp",
  "Configure a GCP project and location": "provider.authDetailAgyGcpRequired",
  "Sign in with your Google enterprise account":
    "provider.authDetailAgyEnterprise",
  "Sign in with your Google account": "provider.authDetailAgyPersonal",
  "GCP project and location configured; verify local ADC credentials":
    "provider.authDetailAgyAdcVerify",
  "OpenCode server rejected the authentication password; check the server password setting":
    "provider.authDetailOpenCodeRejected",
  "Invalid API Base URL: must start with http:// or https:// and include a valid host":
    "provider.authDetailApiInvalidBaseUrl",
  "API key is required": "provider.authDetailApiMissingKey",
  "Timed out connecting to API endpoint": "provider.authDetailApiTimeout",
  "Could not connect to API endpoint": "provider.authDetailApiConnectFailed",
  "API endpoint returned an unexpected response":
    "provider.authDetailApiUnexpectedResponse",
  "API endpoint response exceeded size limit":
    "provider.authDetailApiResponseTooLarge",
};

const AUTH_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  "Google Account": "provider.authLabelGoogleAccount",
  "Gemini Enterprise": "provider.authLabelGeminiEnterprise",
  "Gemini API Key": "provider.authLabelGeminiApiKey",
  "Agent Platform API Key": "provider.authLabelAgentPlatformApiKey",
  "Anthropic API Key": "provider.authLabelAnthropicApiKey",
  "OpenAI API Key": "provider.authLabelOpenAiApiKey",
  "API Key (--api-key)": "provider.authLabelApiKey",
  "Custom Provider": "provider.authLabelCustomProvider",
};

const EXACT_UNAVAILABLE_REASON_KEYS: Readonly<Record<string, TranslationKey>> =
  {
    "Enter a valid local ACP executable path": "provider.reasonAcpPathInvalid",
    "ACP command name is not valid UTF-8": "provider.reasonAcpInvalidCommand",
    "Configure a local executable command for this generic ACP instance":
      "provider.reasonAcpCommandMissing",
    "ACP Registry instance is missing agentId":
      "provider.reasonAcpMissingAgentId",
    "ACP CLI is currently unavailable": "provider.reasonAcpUnavailable",
    "Managed subprocess limit reached": "provider.reasonProcessLimitReached",
    "Could not find agy on PATH or in default install directories":
      "provider.reasonAgyNotFound",
    "OpenCode server rejected the authentication password; check the server password setting":
      "provider.authDetailOpenCodeRejected",
    "Target server is not a supported OpenCode 2.x server":
      "provider.reasonOpenCodeUnsupportedServer",
    "Invalid server URL format": "provider.invalidServerUrl",
    "Server URL must be an HTTP/HTTPS URL without credentials, query parameters, or fragments":
      "provider.invalidServerUrl",
    "Timed out connecting to OpenCode server": "provider.reasonOpenCodeTimeout",
    "Could not connect to OpenCode server":
      "provider.reasonOpenCodeConnectFailed",
    "OpenCode network request failed": "provider.reasonOpenCodeNetworkFailed",
  };

// Localizes `core/platform` `ProcessProbeError` / `ManagedSpawnError` strings into bilingual copy.
function localizePlatformProbeError(
  trimmed: string,
  t: TFunction,
): string | null {
  const execNotFound = trimmed.match(
    /^Executable not found for (.+?):\s*(.+)$/,
  );
  if (execNotFound?.[1] && execNotFound[2]) {
    return t("provider.reasonExecutableNotFound", {
      name: execNotFound[1],
      path: stripWindowsVerbatimPrefix(execNotFound[2]),
    });
  }
  const notOnPath = trimmed.match(/^Could not find (.+?) on PATH$/);
  if (notOnPath?.[1]) {
    return t("provider.reasonNotOnPath", { name: notOnPath[1] });
  }
  const launchFailed = trimmed.match(/^Failed to launch (.+?):\s*([\s\S]+)$/);
  if (launchFailed?.[1] && launchFailed[2]) {
    return t("provider.reasonLaunchFailed", {
      name: launchFailed[1],
      error: launchFailed[2],
    });
  }
  const spawnFailed = trimmed.match(
    /^Failed to spawn provider process:\s*([\s\S]+)$/,
  );
  if (spawnFailed?.[1]) {
    return t("provider.reasonSpawnFailed", { error: spawnFailed[1] });
  }
  return localizePlatformProbeProcessError(trimmed, t);
}

// Localizes `core/platform/src/process.rs` execution and version-check failure messages.
function localizePlatformProbeProcessError(
  trimmed: string,
  t: TFunction,
): string | null {
  const missingStdout = trimmed.match(/^(.+?) is missing stdout$/);
  if (missingStdout?.[1]) {
    return t("provider.reasonMissingStdout", { name: missingStdout[1] });
  }
  const missingStderr = trimmed.match(/^(.+?) is missing stderr$/);
  if (missingStderr?.[1]) {
    return t("provider.reasonMissingStderr", { name: missingStderr[1] });
  }
  const execTimeout = trimmed.match(/^(.+?) execution timed out$/);
  if (execTimeout?.[1]) {
    return t("provider.reasonExecTimeout", { name: execTimeout[1] });
  }
  const execFailed = trimmed.match(/^(.+?) execution failed:\s*([\s\S]+)$/);
  if (execFailed?.[1] && execFailed[2]) {
    return t("provider.reasonExecFailed", {
      name: execFailed[1],
      error: execFailed[2],
    });
  }
  const verTimeout = trimmed.match(/^(.+?) version check timed out$/);
  if (verTimeout?.[1]) {
    return t("provider.reasonVersionTimeout", { name: verTimeout[1] });
  }
  const verStatus = trimmed.match(/^(.+?) version check failed \(([^)]+)\)$/);
  if (verStatus?.[1] && verStatus[2]) {
    return t("provider.reasonVersionExitStatus", {
      name: verStatus[1],
      status: verStatus[2],
    });
  }
  const verFailed = trimmed.match(/^(.+?) version check failed:\s*([\s\S]+)$/);
  if (verFailed?.[1] && verFailed[2]) {
    return t("provider.reasonVersionFailed", {
      name: verFailed[1],
      error: verFailed[2],
    });
  }
  const noVersion = trimmed.match(/^(.+?) did not return a version$/);
  if (noVersion?.[1]) {
    return t("provider.reasonNoVersion", { name: noVersion[1] });
  }
  return null;
}

// Localizes Pi launch-argument validation summaries into plain bilingual copy.
function localizePiLaunchArgs(summary: string, t: TFunction): string {
  if (summary.includes("control characters")) {
    return t("provider.diagPiArgsControlChars");
  }
  if (summary.includes("unmatched quote")) {
    return t("provider.diagPiArgsInvalidQuote");
  }
  if (summary.includes("cannot include '--'")) {
    return t("provider.diagPiArgsDoubleDash");
  }
  if (summary.includes("'--provider' requires '--model'")) {
    return t("provider.diagPiArgsProviderNeedsModel");
  }
  const reserved = summary.match(/'([^']+)' is reserved/);
  if (reserved?.[1]) {
    return t("provider.diagPiArgsReservedFlag", { flag: reserved[1] });
  }
  const missingVal = summary.match(/'([^']+)' requires a value/);
  if (missingVal?.[1]) {
    return t("provider.diagPiArgsMissingValue", { flag: missingVal[1] });
  }
  const unsupported = summary.match(/'([^']+)' is not supported/);
  if (unsupported?.[1]) {
    return t("provider.diagPiArgsUnsupportedFlag", { flag: unsupported[1] });
  }
  const positional = summary.match(/positional prompt '([^']+)'/);
  if (positional?.[1]) {
    return t("provider.diagPiArgsPositional", { arg: positional[1] });
  }
  return summary;
}

// Localizes OpenCode 1.x unsupported diagnostic summaries and details.
function localizeOpenCodeV1(
  summary: string,
  t: TFunction,
): { summary: string; detail: string | null } {
  const version = summary.match(/\(([^)]+)\)/)?.[1];
  const isRemote = summary.includes("remote OpenCode server");
  const localizedSummary = version
    ? t(
        isRemote
          ? "provider.diagOpenCodeV1Remote"
          : "provider.diagOpenCodeV1Local",
        { version },
      )
    : t("provider.diagOpenCodeV1Generic");
  return {
    summary: localizedSummary,
    detail: t("provider.diagOpenCodeV1Detail"),
  };
}

// Localizes a backend error/warning ProviderDiagnosticItem into plain summary + cleaned detail.
export function localizeProviderDiagnostic(
  diag: ProviderDiagnosticItem,
  t: TFunction,
): { summary: string; detail: string | null } {
  const detail = diag.detail ? stripWindowsVerbatimPrefix(diag.detail) : null;
  switch (diag.code) {
    case "claude_node_too_old": {
      const found =
        diag.summary.match(/found ([^)]+)\)/i)?.[1] ??
        diag.summary.match(/Node\.js\s+(v?\d+\.\d+[^\s;]*)/i)?.[1];
      return {
        summary:
          (found && t("provider.diagClaudeNodeTooOld", { version: found })) ||
          localizePlatformProbeError(diag.summary.trim(), t) ||
          t("provider.diagClaudeNodeMissing"),
        detail: t("provider.diagNodeInstallHint"),
      };
    }
    case "claude_node_missing":
      return {
        summary: t("provider.diagClaudeNodeMissing"),
        detail: t("provider.diagNodeInstallHint"),
      };
    case "claude_node_error":
      return {
        summary:
          localizePlatformProbeError(diag.summary.trim(), t) ??
          t("provider.diagClaudeNodeError"),
        detail: t("provider.diagNodeInstallHint"),
      };
    case "claude_bridge_missing":
      return { summary: t("provider.diagClaudeBridgeMissing"), detail };
    case "claude_bridge_unreadable":
      return { summary: t("provider.diagClaudeBridgeUnreadable"), detail };
    case "claude_cli_missing":
    case "claude_cli_error":
      return {
        summary:
          localizePlatformProbeError(diag.summary.trim(), t) ??
          t("provider.diagClaudeCliError"),
        detail,
      };
    case "codex_shadow_home":
      return { summary: t("provider.diagCodexShadowHome"), detail };
    case "codex_shadow_link": {
      const dir = diag.summary
        .match(/(?:directory|entry):\s*(.+)$/)?.[1]
        ?.trim();
      return {
        summary: dir
          ? t("provider.diagCodexShadowLink", { dir })
          : t("provider.diagCodexShadowHome"),
        detail,
      };
    }
    case "opencode_v1_unsupported":
      return localizeOpenCodeV1(diag.summary, t);
    case "pi_invalid_launch_args":
      return { summary: localizePiLaunchArgs(diag.summary, t), detail: null };
    case "claude_node_ready":
    case "claude_bridge_ready":
    case "claude_cli_ready":
      return {
        summary:
          localizePlatformProbeError(diag.summary.trim(), t) ??
          stripWindowsVerbatimPrefix(diag.summary),
        detail,
      };
  }
}

// Localizes a backend ProviderAuthStatus detail or API catalog error when it matches a known English pattern.
export function localizeProviderAuthDetail(
  detail: string | null | undefined,
  t: TFunction,
): string | null {
  if (!detail) return null;
  const trimmed = detail.trim();
  const key = AUTH_DETAIL_KEYS[trimmed];
  if (key) return t(key);
  const apiUnauth = trimmed.match(/^API authentication failed \(HTTP (\d+)\)$/);
  if (apiUnauth?.[1]) {
    return t("provider.authDetailApiUnauthorized", { code: apiUnauth[1] });
  }
  const apiModelsUnavailable = trimmed.match(
    /^API endpoint returned HTTP (\d+); \/models is unavailable$/,
  );
  if (apiModelsUnavailable?.[1]) {
    return t("provider.testResultModelsUnsupported", {
      code: apiModelsUnavailable[1],
    });
  }
  const apiStatus = trimmed.match(/^API endpoint returned HTTP (\d+)$/);
  if (apiStatus?.[1]) {
    return t("provider.authDetailApiHttpStatus", { code: apiStatus[1] });
  }
  return stripWindowsVerbatimPrefix(detail);
}

// Localizes generic English auth labels while preserving brand/plan identifiers verbatim.
export function localizeProviderAuthLabel(
  label: string | null | undefined,
  t: TFunction,
): string | null {
  if (!label) return null;
  const trimmed = label.trim();
  const exact = AUTH_LABEL_KEYS[trimmed];
  if (exact) return t(exact);
  if (/^API Key \(([^)]+)\)$/.test(trimmed)) {
    return t("provider.authLabelApiKey");
  }
  return trimmed;
}

// Localizes ACP and OpenCode pattern-based ProviderStatus::Unavailable reasons with multiline suffixes.
function localizeAdapterUnavailableReason(
  trimmed: string,
  t: TFunction,
): string | null {
  const acpNotFound = trimmed.match(/^ACP executable not found:\s*(.+)$/);
  if (acpNotFound?.[1]) {
    return t("provider.reasonAcpNotFound", {
      path: stripWindowsVerbatimPrefix(acpNotFound[1]),
    });
  }
  const acpAgentMissing = trimmed.match(/^ACP agent (.+) CLI was not found/);
  if (acpAgentMissing?.[1]) {
    return t("provider.reasonAcpAgentNotFound", { id: acpAgentMissing[1] });
  }
  const acpTimeout = trimmed.match(
    /^ACP initialize probe timed out(?:\s*\(stderr:\s*([\s\S]+)\))?$/,
  );
  if (acpTimeout) {
    const detail = acpTimeout[1]?.trim();
    return detail
      ? t("provider.reasonAcpProbeTimeoutDetail", { detail })
      : t("provider.reasonAcpProbeTimeout");
  }
  const acpProbeFailed = trimmed.match(
    /^ACP initialize probe failed:\s*([\s\S]+)$/,
  );
  if (acpProbeFailed?.[1]) {
    return t("provider.reasonAcpProbeFailed", {
      error: acpProbeFailed[1].trim(),
    });
  }
  const ocHttp = trimmed.match(/^OpenCode server returned HTTP (\d+)$/);
  if (ocHttp?.[1]) {
    return t("provider.reasonOpenCodeHttp", { code: ocHttp[1] });
  }
  const ocVersion = trimmed.match(/^Unrecognized OpenCode version:\s*(.+)$/);
  if (ocVersion?.[1]) {
    return t("provider.reasonOpenCodeUnknownVersion", {
      version: ocVersion[1],
    });
  }
  const ocStartTimeout = trimmed.match(
    /^OpenCode server startup timed out(?::\s*([\s\S]*))?$/,
  );
  if (ocStartTimeout) {
    const detail = ocStartTimeout[1]?.trim();
    return detail
      ? t("provider.reasonOpenCodeStartTimeoutDetail", { detail })
      : t("provider.reasonOpenCodeStartTimeout");
  }
  const ocStartStatus = trimmed.match(
    /^OpenCode server failed to start \(([^)]+)\)(?::\s*([\s\S]*))?$/,
  );
  if (ocStartStatus?.[1]) {
    const detail = ocStartStatus[2]?.trim();
    return detail
      ? t("provider.reasonOpenCodeStartStatusDetail", {
          status: ocStartStatus[1],
          detail,
        })
      : t("provider.reasonOpenCodeStartStatus", { status: ocStartStatus[1] });
  }
  const ocStartFailed = trimmed.match(
    /^Failed to start OpenCode:\s*([\s\S]+)$/,
  );
  if (ocStartFailed?.[1]) {
    return t("provider.reasonOpenCodeStartFailed", {
      error: ocStartFailed[1].trim(),
    });
  }
  return null;
}

// Localizes a backend ProviderStatus::Unavailable.reason string into plain bilingual copy.
export function localizeUnavailableReason(
  reason: string | null | undefined,
  t: TFunction,
): string | null {
  if (!reason) return null;
  const trimmed = reason.trim();
  const exact = EXACT_UNAVAILABLE_REASON_KEYS[trimmed];
  if (exact) return t(exact);
  return (
    localizePlatformProbeError(trimmed, t) ??
    localizeAdapterUnavailableReason(trimmed, t) ??
    stripWindowsVerbatimPrefix(trimmed)
  );
}
