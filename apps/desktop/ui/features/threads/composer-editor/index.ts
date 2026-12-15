/**
 * Barrel exports for the Lexical rich-token composer editor, virtualized token popover,
 * atomic `WorkspaceReferenceNode`, trigger/drop helpers, and Markdown serialization utilities.
 */
export {
  ComposerClipboardPlugin,
  registerComposerClipboardAndAtomicDelete,
} from "./ComposerClipboardPlugin";
export {
  ComposerEditor,
  type ComposerEditorChange,
  type ComposerEditorHandle,
  type ComposerEditorProps,
  type ComposerRichDraftPayload,
  insertMentionTriggerInEditor,
  insertSlashTriggerInEditor,
  readEditorSnapshot,
  replaceEditorWithPlainText,
} from "./ComposerEditor";
export {
  ComposerTokenPopover,
  type ComposerTokenPopoverItem,
  type ComposerTokenPopoverProps,
} from "./ComposerTokenPopover";
export {
  buildInvalidReferenceIssueMap,
  buildWorkspaceReferenceMarkdown,
  createWorkspaceReference,
  deduplicateWorkspaceReferences,
  normalizeWorkspaceRelativePath,
  workspaceReferenceIssueMessageKey,
  workspaceReferenceLabelFromPath,
} from "./referenceMarkdown";
export {
  $collectSlashCommandNodes,
  $createSlashCommandNode,
  $isSlashCommandNode,
  type SerializedSlashCommandNode,
  SlashCommandNode,
  type SlashCommandNodePayload,
} from "./SlashCommandNode";
export {
  SlashCommandPlugin,
  type SlashCommandPluginProps,
} from "./SlashCommandPlugin";
export {
  createPromptStartSlashSnapshot,
  extractPromptStartSlashTrigger,
  isSlashPopupSuppressedByUpdateTags,
  type LocalSlashCommandAction,
  type LocalSlashDescriptions,
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
  rankSlashCommandCandidates,
  type SlashCommandCandidate,
  scoreSlashCommandCandidate,
  slashCommandBadgeKey,
} from "./slashCommandHelpers";
export {
  type ActiveComposerTokenSnapshot,
  type ActiveComposerTrigger,
  type ComposerEnterSubmitOptions,
  type ComposerTextSelectionSnapshot,
  type ComposerTokenTrigger,
  createActiveTokenSnapshot,
  extractActiveComposerTrigger,
  extractActiveMentionTrigger,
  extractActiveSlashTrigger,
  getComposerTriggerSignature,
  getTokenReplacementRange,
  getWrappedPopoverIndex,
  reconcileActiveTokenSnapshot,
  resolveDroppedWorkspacePaths,
  shouldFreezeTriggerWhileComposing,
  shouldSubmitComposerEnter,
} from "./tokenTriggers";
export {
  type PreSubmitReferenceValidationParams,
  type PreSubmitReferenceValidationResult,
  validateReferencesBeforeSubmit,
} from "./validateReferencesBeforeSubmit";
export {
  WorkspaceMentionPlugin,
  type WorkspaceMentionPluginProps,
} from "./WorkspaceMentionPlugin";
export {
  $applyWorkspaceReferenceIssues,
  $collectWorkspaceReferenceNodes,
  $collectWorkspaceReferences,
  $createWorkspaceReferenceNode,
  $getComposerPromptMarkdown,
  $isWorkspaceReferenceNode,
  type ComposerLoadedSnapshot,
  type ComposerLoadPayload,
  loadComposerPayloadIntoEditor,
  type SerializedWorkspaceReferenceNode,
  WorkspaceReferenceNode,
  type WorkspaceReferencePayload,
} from "./WorkspaceReferenceNode";
