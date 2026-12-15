/**
 * Narrow public facade for External MCP management settings, redacted trust review modal,
 * failure diagnostic popover, and non-blocking composer extensions status popover.
 */
export {
  ComposerExtensionsButton,
  type ComposerExtensionsButtonProps,
  ComposerExtensionsPopoverBody,
  type ComposerExtensionsPopoverBodyProps,
} from "./ComposerExtensionsButton";
export {
  ExternalMcpFormDialog,
  ExternalMcpFormDialogBody,
  type ExternalMcpFormDialogBodyProps,
  type ExternalMcpFormDialogProps,
} from "./ExternalMcpFormDialog";
export {
  ExternalMcpRow,
  type ExternalMcpRowProps,
  McpToolsListPanel,
  type McpToolsListPanelProps,
} from "./ExternalMcpRow";
export {
  ExternalMcpSection,
  ExternalMcpSectionBody,
  type ExternalMcpSectionBodyProps,
} from "./ExternalMcpSection";
export {
  McpFailureDiagnosticBody,
  type McpFailureDiagnosticBodyProps,
  McpFailureDiagnosticPopover,
  type McpFailureDiagnosticPopoverProps,
} from "./McpFailureDiagnosticPopover";
export {
  buildCreateExternalMcpInput,
  buildExternalMcpFormKey,
  buildUpdateExternalMcpInput,
  type ComposerExtensionIndicator,
  computeComposerExtensionIndicator,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  type EditableKeyValueRow,
  type ExternalMcpFormDraft,
  failureHintKeyForKind,
  type GroupedExternalMcpServers,
  groupMcpServers,
  runMcpBusyMutation,
  type SecretEditAction,
  useExtensionUnreadStore,
  validateExternalMcpDraft,
} from "./mcpHelpers";
export {
  WorkspaceTrustReviewDialog,
  WorkspaceTrustReviewDialogBody,
  type WorkspaceTrustReviewDialogBodyProps,
  type WorkspaceTrustReviewDialogProps,
} from "./WorkspaceTrustReviewDialog";
