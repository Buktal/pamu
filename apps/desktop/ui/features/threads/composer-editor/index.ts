/**
 * Barrel exports for the Lexical rich-token composer editor, virtualized token popover,
 * atomic `WorkspaceReferenceNode`, trigger/drop helpers, and Markdown serialization utilities.
 */

export { annotateReferencesBeforeSubmit } from "./annotateReferencesBeforeSubmit";
export {
  readEditorSnapshot,
  replaceEditorWithPlainText,
} from "./ComposerEditor";
export { buildInvalidReferenceIssueMap } from "./referenceMarkdown";
export {
  mergeSlashCommandCandidates,
  normalizeLeadingChineseSlash,
} from "./slashCommandHelpers";
export { extractActiveMentionTrigger } from "./tokenTriggers";

export {
  $applyWorkspaceReferenceIssues,
  $collectWorkspaceReferenceNodes,
  $collectWorkspaceReferences,
  $createWorkspaceReferenceNode,
  loadComposerPayloadIntoEditor,
  WorkspaceReferenceNode,
} from "./WorkspaceReferenceNode";
