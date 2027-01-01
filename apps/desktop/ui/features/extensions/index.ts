/**
 * Public entry point for workspace extensions UI: Skills, Project rules, and
 * External MCP settings views, editor opener, and discovery filtering helpers.
 */

export { ExtensionsSectionView } from "./ExtensionsSection";
export { openWorkspaceExtensionFile } from "./extensionFileOpener";
export {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildNativeImportRequest,
  buildUpdateExternalMcpInput,
  createEmptyExternalMcpDraft,
  deriveNativeImportConflictContext,
  draftFromExternalMcpConfig,
  ExternalMcpFormDialogBody,
  ExternalMcpSectionBody,
  formatMcpServerSummary,
  groupMcpServers,
  McpFailureDiagnosticBody,
  McpToolsListPanel,
  NativeMcpImportDialogBody,
  parseMcpJsonSnippet,
  redactMcpDisplayUrl,
  runMcpBusyMutation,
  suggestUniqueNativeImportName,
  validateExternalMcpDraft,
} from "./mcp";
export { RulesSectionBody } from "./RulesSection";
export { SkillsSectionBody } from "./SkillsSection";
export {
  filterMcpDiagnostics,
  filterProjectRules,
  filterRuleDiagnostics,
  filterSkillDiagnostics,
  filterSkills,
  groupProjectRules,
  groupSkills,
  resolveProviderRuleHints,
  scopeProjectRulesForProvider,
  summarizeDiagnostics,
} from "./skillHelpers";
export { resolveSelectedExtensionsProviderId } from "./useWorkspaceExtensions";
