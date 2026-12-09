/**
 * Narrow external interface for the `features/composer` module.
 * Exposes the shared `ComposerTray`, attachment hooks/store, queued banner, seed settings resolver,
 * and active File Explorer reference bridge without leaking internal editor/catalog barrels.
 */
export {
  type ComposerAttachmentItem,
  HOME_ATTACHMENT_SCOPE,
  TurnAttachmentsList,
  toTurnAttachmentMetas,
  useComposerAttachmentStore,
  useComposerAttachments,
} from "./attachments";
export {
  ComposerTray,
  type ComposerTrayAttachments,
  type ComposerTrayProps,
} from "./ComposerTray";
export {
  type ComposerCompactionState,
  ContextUsageButton,
  type ContextUsageButtonProps,
  ContextUsagePopoverBody,
  type ContextUsageRingModel,
  deriveContextUsageRingModel,
  formatCompactTokenCount,
} from "./ContextUsageButton";
export type {
  ProviderInstanceSwitchControl,
  ProviderInstanceSwitchOption,
} from "./catalog/ModelPickerSections";
export { resolveProviderSeedExecutionSettings } from "./catalog/modelCatalogUtils";
export { insertWorkspaceReferenceIntoActiveComposer } from "./composerReferenceBridge";
export type {
  ComposerEditorChange,
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "./editor/ComposerEditor";
export {
  type ParsedCompactSlashCommand,
  parseCompactSlashCommand,
} from "./editor/slashCommandHelpers";
export { QueuedTurnBanner } from "./QueuedTurnBanner";
