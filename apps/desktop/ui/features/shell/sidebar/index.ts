/**
 * Narrow facade for workspace/thread sidebar navigation, global thread search, and delete dialogs.
 */
export {
  type BatchDeleteTarget,
  BatchThreadDeleteDialog,
  ThreadDeleteDialog,
} from "@/components/thread-dialogs";
export { Sidebar } from "./Sidebar";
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
