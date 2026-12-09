/**
 * Narrow facade for workspace/thread sidebar navigation, global thread search, and delete dialogs.
 */
export {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
} from "./BatchThreadDeleteDialog";
export { Sidebar } from "./Sidebar";
export { ThreadDeleteDialog } from "./ThreadDeleteDialog";
export { ThreadSearchDialog } from "./ThreadSearchDialog";
export {
  buildSearchHighlightSegments,
  type GroupedThreadSearchHits,
  groupSearchHits,
  type HighlightSegment,
  resolveDefaultSearchScope,
  searchHitKey,
  stepSearchSelectionIndex,
  type ThreadSearchScope,
} from "./threadSearchModel";
