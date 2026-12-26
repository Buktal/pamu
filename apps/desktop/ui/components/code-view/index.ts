/**
 * Public entry point for the unified `@pierre/diffs` `<CodeView>` component and worker pool provider.
 * Shiki catalog and grammar loaders stay imported via their direct submodules so `shikiWorker.ts`
 * never pulls React or `@pierre/diffs` into its worker chunk.
 */
export { CodeView } from "./CodeView";
export {
  type CodeViewReviewAnnotation,
  codeCommentPriorityBadgeClass,
} from "./codeViewModel";
