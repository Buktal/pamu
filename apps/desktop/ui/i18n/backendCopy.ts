/**
 * Maps known English strings emitted by Rust probes, adapter notices, and ACP form elicitation
 * defaults onto localized Layer-B UI copy, returning unrecognized strings unchanged.
 *
 * Mirrored Rust sources:
 * - `apps/desktop/src-tauri/src/providers/marketplace/version.rs`
 * - `core/platform/src/process.rs`
 * - `core/platform/src/process_tree.rs`
 * - `core/adapters/acp/src/elicitation.rs`
 * - `core/adapters/acp/src/flavor/capabilities.rs`
 * - `core/adapters/antigravity/src/flavor.rs`
 * - `core/adapters/opencode/src/lib.rs`
 */
import type { TranslationKey, TranslationParams } from "./runtime";

type BackendCopyTranslateFn = ((key: TranslationKey) => string) &
  ((key: TranslationKey, params: TranslationParams) => string);

const CLI_VERSION_STATUS_RE = /^CLI version check failed \((.+)\)$/;
const CLI_VERSION_DETAIL_RE = /^CLI version check failed:\s*(.+)$/;
const CLI_LAUNCH_DETAIL_RE = /^Failed to launch CLI:\s*(.+)$/;

// Mirror of exact English summaries in:
// - core/adapters/acp/src/flavor/capabilities.rs
// - core/adapters/antigravity/src/flavor.rs
// - core/adapters/opencode/src/lib.rs
const BACKEND_NOTICE_KEYS: Readonly<Record<string, TranslationKey>> = {
  "Pamu does not inject untrusted .mcp.json servers, but some ACP agents may read workspace .mcp.json directly without a client disable flag.":
    "errors.backend.noticeAcpMcpJson",
  "Workspace contains .gemini/settings.json; Antigravity ACP has no protocol switch to block native workspace config auto-loading.":
    "errors.backend.noticeAntigravityGeminiSettings",
  "Remote OpenCode server controls project config loading; Pamu cannot enforce local OPENCODE_DISABLE_PROJECT_CONFIG on remote instances.":
    "errors.backend.noticeRemoteOpenCodeConfig",
};

// Localizes known marketplace CLI version-probe failure strings from `version.rs` and `process.rs`.
export function localizeCliBrokenReason(
  reason: string,
  t: BackendCopyTranslateFn,
): string {
  const trimmed = reason.trim();
  if (trimmed === "CLI version check timed out") {
    return t("errors.backend.cliVersionTimeout");
  }
  const statusMatch = CLI_VERSION_STATUS_RE.exec(trimmed);
  if (statusMatch?.[1]) {
    return t("errors.backend.cliVersionFailedStatus", {
      status: statusMatch[1],
    });
  }
  const detailMatch = CLI_VERSION_DETAIL_RE.exec(trimmed);
  if (detailMatch?.[1]) {
    return t("errors.backend.cliVersionFailedDetail", {
      detail: detailMatch[1],
    });
  }
  const launchMatch = CLI_LAUNCH_DETAIL_RE.exec(trimmed);
  if (launchMatch?.[1]) {
    return t("errors.backend.cliLaunchFailed", {
      detail: launchMatch[1],
    });
  }
  if (trimmed === "Could not find node on PATH") {
    return t("errors.backend.cliMissingNode");
  }
  if (
    trimmed === "CLI is missing stdout" ||
    trimmed === "CLI is missing stderr"
  ) {
    return t("errors.backend.cliMissingStream");
  }
  if (trimmed === "Managed subprocess limit reached") {
    return t("errors.backend.cliSubprocessLimit");
  }
  return reason;
}

// Localizes known adapter native-config notice summaries emitted by Rust adapters.
export function localizeBackendNotice(
  summary: string,
  t: BackendCopyTranslateFn,
): string {
  const key = BACKEND_NOTICE_KEYS[summary.trim()];
  return key ? t(key) : summary;
}

// Localizes boolean choice labels ("Yes" / "No") emitted by ACP form elicitation.
export function localizeElicitationOption(
  label: string,
  t: BackendCopyTranslateFn,
): string {
  if (label === "Yes") return t("errors.backend.elicitationYes");
  if (label === "No") return t("errors.backend.elicitationNo");
  return label;
}
