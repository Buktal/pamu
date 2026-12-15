/**
 * Barrel exports for composer attachment models, store, hook, drop overlay, strip, and turn history chips.
 */
export { AttachmentStrip } from "./AttachmentStrip";
export { useProviderCapabilitiesMap } from "./attachmentInputHelpers";
export {
  type AttachmentSubmissionGuard,
  basenameFromPath,
  type ComposerAttachmentItem,
  type ComposerAttachmentStatus,
  createPastedTextFilename,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  formatAttachmentBytes,
  isImageAttachmentMime,
  MAX_STAGING_CONCURRENCY_PER_SCOPE,
  MAX_TURN_ATTACHMENTS,
  MAX_TURN_ATTACHMENTS_TOTAL_BYTES,
  OVERSIZED_PASTE_TEXT_THRESHOLD_BYTES,
  type ProviderAttachmentWarning,
  type ProviderAttachmentWarningKind,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  toTurnAttachmentMetas,
  utf8ByteLength,
} from "./attachmentModel";
export { ComposerDropOverlay } from "./ComposerDropOverlay";
export {
  HOME_ATTACHMENT_SCOPE,
  useComposerAttachmentStore,
} from "./composerAttachmentStore";
export { TurnAttachmentsList } from "./TurnAttachmentsList";
export { useComposerAttachments } from "./useComposerAttachments";
