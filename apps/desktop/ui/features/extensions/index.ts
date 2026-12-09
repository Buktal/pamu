/**
 * Public entry point for workspace extensions UI: Rules & Skills settings view,
 * workspace extensions query hook, editor opener, and skill ranking helpers.
 */
export { extensionsLocale } from "./i18n";
export {
  buildCreateExternalMcpInput,
  buildUpdateExternalMcpInput,
  type ComposerExtensionIndicator,
  ComposerExtensionsButton,
  type ComposerExtensionsButtonProps,
  ComposerExtensionsPopoverBody,
  type ComposerExtensionsPopoverBodyProps,
  computeComposerExtensionIndicator,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  type EditableKeyValueRow,
  ExternalMcpFormDialog,
  ExternalMcpFormDialogBody,
  type ExternalMcpFormDialogBodyProps,
  type ExternalMcpFormDialogProps,
  type ExternalMcpFormDraft,
  ExternalMcpRow,
  type ExternalMcpRowProps,
  ExternalMcpSection,
  ExternalMcpSectionBody,
  type ExternalMcpSectionBodyProps,
  failureHintKeyForKind,
  type GroupedExternalMcpServers,
  groupMcpServers,
  McpFailureDiagnosticBody,
  type McpFailureDiagnosticBodyProps,
  McpFailureDiagnosticPopover,
  type McpFailureDiagnosticPopoverProps,
  type SecretEditAction,
  useExtensionUnreadStore,
  validateExternalMcpDraft,
  WorkspaceTrustReviewDialog,
  WorkspaceTrustReviewDialogBody,
  type WorkspaceTrustReviewDialogBodyProps,
  type WorkspaceTrustReviewDialogProps,
} from "./mcp";
export {
  type OpenWorkspaceExtensionFileParams,
  openWorkspaceFileInEditor,
} from "./openWorkspaceFileInEditor";
export {
  RulesAndSkillsSection,
  RulesAndSkillsSectionBody,
  type RulesAndSkillsSectionBodyProps,
} from "./RulesAndSkillsSection";
export {
  type DiagnosticsCounts,
  filterRulesAndSkills,
  formatInsertedSkillToken,
  rankComposerSkills,
  summarizeDiagnostics,
} from "./skillHelpers";
export {
  EMPTY_EXTENSIONS_SNAPSHOT,
  type UseWorkspaceExtensionsParams,
  useWorkspaceExtensions,
  workspaceExtensionsQueryKey,
} from "./useWorkspaceExtensions";
