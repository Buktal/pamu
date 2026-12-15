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
  useProviderCapabilitiesMap,
} from "../composer-attachments";
export type {
  ProviderInstanceSwitchControl,
  ProviderInstanceSwitchOption,
} from "../composer-catalog/ModelPickerSections";
export { resolveProviderSeedExecutionSettings } from "../composer-catalog/modelCatalogUtils";
export type {
  ComposerEditorChange,
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "../composer-editor/ComposerEditor";
export {
  type ParsedCompactSlashCommand,
  parseCompactSlashCommand,
} from "../composer-editor/slashCommandHelpers";
export {
  ComposerTray,
  type ComposerTrayAttachments,
  type ComposerTrayProps,
} from "./ComposerTray";
export {
  CONTEXT_COMPACTION_REMINDER_THRESHOLD,
  type ComposerCompactionState,
  ContextCompactionReminderBanner,
  type ContextCompactionReminderBannerProps,
  type ContextCompactionReminderModel,
  type ContextCompactionReminderParams,
  ContextUsageButton,
  type ContextUsageButtonProps,
  ContextUsagePopoverBody,
  type ContextUsageRingModel,
  deriveContextCompactionReminder,
  deriveContextUsageRingModel,
  formatCompactTokenCount,
  resolveScopedThreadUsageSummary,
} from "./ContextUsageButton";
export { getPermissionModeSpec } from "./permissionModes";
export {
  QueuedFollowupsStrip,
  type QueuedFollowupsStripProps,
} from "./QueuedFollowupsStrip";
export { QueuedTurnBanner } from "./QueuedTurnBanner";
