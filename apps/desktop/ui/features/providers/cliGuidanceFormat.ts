/**
 * Exhaustive bilingual i18n mappers for structured CLI installation, upgrade, and uninstall guidance.
 * Shared by the Agent Marketplace command dialog and provider status install card.
 */
import type {
  CliGuidanceChannelKind,
  CliGuidanceTemplateKind,
} from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

// Maps a structured CLI guidance channel kind exhaustively into its localized i18n key.
export function getCliGuidanceChannelKey(
  kind: CliGuidanceChannelKind,
): TranslationKey {
  switch (kind) {
    case "official_power_shell":
      return "provider.guidanceChannelOfficialPowerShell";
    case "official_shell":
      return "provider.guidanceChannelOfficialShell";
    case "cli_self_update":
      return "provider.guidanceChannelCliSelfUpdate";
    case "official_docs":
      return "provider.guidanceChannelOfficialDocs";
    case "npm_global":
      return "provider.guidanceChannelNpmGlobal";
    case "open_code_cli":
      return "provider.guidanceChannelOpenCodeCli";
    case "npm_npx":
      return "provider.guidanceChannelNpmNpx";
    case "uv_tool":
      return "provider.guidanceChannelUvTool";
    case "official_website":
      return "provider.guidanceChannelOfficialWebsite";
  }
}

// Maps a structured CLI guidance template kind exhaustively into its localized i18n key.
export function getCliGuidanceTemplateKey(
  kind: CliGuidanceTemplateKind,
): TranslationKey {
  switch (kind) {
    case "claude_install_power_shell":
      return "provider.guidanceTemplateClaudeInstallPowerShell";
    case "claude_install_shell":
      return "provider.guidanceTemplateClaudeInstallShell";
    case "claude_upgrade":
      return "provider.guidanceTemplateClaudeUpgrade";
    case "claude_uninstall":
      return "provider.guidanceTemplateClaudeUninstall";
    case "codex_install":
      return "provider.guidanceTemplateCodexInstall";
    case "codex_upgrade":
      return "provider.guidanceTemplateCodexUpgrade";
    case "codex_uninstall":
      return "provider.guidanceTemplateCodexUninstall";
    case "antigravity_install_power_shell":
      return "provider.guidanceTemplateAntigravityInstallPowerShell";
    case "antigravity_install_shell":
      return "provider.guidanceTemplateAntigravityInstallShell";
    case "antigravity_uninstall":
      return "provider.guidanceTemplateAntigravityUninstall";
    case "open_code_install_power_shell":
      return "provider.guidanceTemplateOpenCodeInstallPowerShell";
    case "open_code_install_shell":
      return "provider.guidanceTemplateOpenCodeInstallShell";
    case "open_code_upgrade":
      return "provider.guidanceTemplateOpenCodeUpgrade";
    case "open_code_uninstall":
      return "provider.guidanceTemplateOpenCodeUninstall";
    case "pi_install":
      return "provider.guidanceTemplatePiInstall";
    case "pi_upgrade":
      return "provider.guidanceTemplatePiUpgrade";
    case "pi_uninstall":
      return "provider.guidanceTemplatePiUninstall";
    case "registry_npx_install":
      return "provider.guidanceTemplateRegistryNpxInstall";
    case "registry_npx_upgrade":
      return "provider.guidanceTemplateRegistryNpxUpgrade";
    case "registry_npx_uninstall":
      return "provider.guidanceTemplateRegistryNpxUninstall";
    case "registry_uvx_install":
      return "provider.guidanceTemplateRegistryUvxInstall";
    case "registry_uvx_upgrade":
      return "provider.guidanceTemplateRegistryUvxUpgrade";
    case "registry_uvx_uninstall":
      return "provider.guidanceTemplateRegistryUvxUninstall";
    case "registry_binary_website":
      return "provider.guidanceTemplateRegistryBinaryWebsite";
  }
}
