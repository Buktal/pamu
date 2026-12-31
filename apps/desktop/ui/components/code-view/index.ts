/**
 * Public entry point for the unified `@pierre/diffs` `<CodeView>` component, inline diff comment
 * widgets, bottom review bar, and worker pool provider. Shiki catalog and grammar loaders stay
 * imported via their direct submodules so `shikiWorker.ts` never pulls React or `@pierre/diffs`.
 */
export { CodeView } from "./CodeView";
export {
  type CodeViewDiffAnnotation,
  type CodeViewReviewAnnotation,
  codeCommentPriorityBadgeClass,
} from "./codeViewModel";
export {
  DiffLineCommentCard,
  DiffLineCommentEditor,
  renderDiffCommentAnnotation,
} from "./DiffCommentWidgets";
export {
  DiffLineCommentTrigger,
  DiffLinePickerDialog,
} from "./DiffLinePickerDialog";
export { DiffReviewBar } from "./DiffReviewBar";
export { useDiffLineComments } from "./useDiffLineComments";
