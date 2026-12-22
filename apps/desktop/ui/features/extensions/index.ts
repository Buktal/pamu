/**
 * Public entry point for workspace extensions UI: Rules & Skills settings view,
 * workspace extensions query hook, editor opener, and skill ranking helpers.
 */

export {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildNativeImportRequest,
  buildUpdateExternalMcpInput,
  ComposerExtensionsButton,
  ComposerExtensionsPopoverBody,
  computeComposerExtensionIndicator,
  createEmptyExternalMcpDraft,
  deriveNativeImportConflictContext,
  draftFromExternalMcpConfig,
  ExternalMcpFormDialogBody,
  ExternalMcpSection,
  ExternalMcpSectionBody,
  groupMcpServers,
  McpFailureDiagnosticBody,
  McpToolsListPanel,
  NativeMcpImportDialogBody,
  runMcpBusyMutation,
  suggestUniqueNativeImportName,
  useExtensionUnreadStore,
  validateExternalMcpDraft,
  WorkspaceTrustReviewDialogBody,
} from "./mcp";
export {
  openWorkspaceExtensionFile,
  RulesAndSkillsSection,
  RulesAndSkillsSectionBody,
} from "./RulesAndSkillsSection";
export {
  filterRulesAndSkills,
  summarizeDiagnostics,
} from "./skillHelpers";
export { resolveSelectedExtensionsProviderId } from "./useWorkspaceExtensions";
