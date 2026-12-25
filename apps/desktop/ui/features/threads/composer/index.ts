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
} from "@/features/threads/composer-attachments";
export { ModelPickerPopover } from "@/features/threads/composer-catalog/ModelPickerPopover";
export type {
  ProviderInstanceSwitchControl,
  ProviderInstanceSwitchOption,
} from "@/features/threads/composer-catalog/ModelPickerSections";
export { resolveProviderSeedExecutionSettings } from "@/features/threads/composer-catalog/modelCatalogUtils";
export type {
  ComposerEditorChange,
  ComposerEditorHandle,
  ComposerRichDraftPayload,
} from "@/features/threads/composer-editor/ComposerEditor";
export { parseCompactSlashCommand } from "@/features/threads/composer-editor/slashCommandHelpers";
export {
  ComposerTray,
  type ComposerTrayAttachments,
} from "./ComposerTray";
export {
  CONTEXT_COMPACTION_REMINDER_THRESHOLD,
  type ComposerCompactionState,
  ContextCompactionReminderBanner,
  ContextUsageButton,
  ContextUsagePopoverBody,
  deriveContextCompactionReminder,
  deriveContextUsageRingModel,
  formatCompactTokenCount,
  resolveScopedThreadUsageSummary,
} from "./context/ContextUsageButton";
export { PermissionModeSelector } from "./permission/PermissionModeSelector";
export { getPermissionModeSpec } from "./permission/permissionModes";
export { QueuedFollowupsStrip } from "./QueuedFollowupsStrip";
export { QueuedTurnBanner } from "./QueuedTurnBanner";
