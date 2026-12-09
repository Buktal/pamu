/**
 * Public entry point for the unified `@pierre/diffs` `<CodeView>` component and worker pool provider.
 */
export {
  CodeView,
  type CodeViewDiffProps,
  type CodeViewFileProps,
  type CodeViewProps,
} from "./CodeView";
export {
  buildDiffCodeViewItem,
  buildFileCodeViewItem,
  CODE_VIEW_THEME_NAMES,
  CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
  type CodeViewThemeName,
  countDiffLines,
  countTextLines,
  DIFF_WORKER_IDLE_TTL_MS,
  fnv1a32,
  HIGH_LINE_COUNT_THRESHOLD,
  type ParsedCodeViewPatch,
  PREFERRED_CODE_HIGHLIGHTER,
  parsePatchForCodeView,
  resolveCodeViewThemeName,
  resolveCodeViewTokenizeMaxLength,
  resolveDiffWorkerPoolSize,
} from "./codeViewModel";
export {
  DiffWorkerPoolProvider,
  useDiffWorkerPool,
  useDiffWorkerPoolReady,
} from "./DiffWorkerPoolProvider";
