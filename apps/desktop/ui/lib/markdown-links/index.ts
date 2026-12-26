/**
 * Public entry point for pure Markdown workspace link parsers, CJK URL guards, and remark plugins.
 */
export { normalizeMarkdownCjkBareUrls } from "./cjkBareUrl";
export {
  isCandidateMarkdownFileTarget,
  isLikelyAuthoredFileTitle,
  parseCodeFenceTitle,
  parseFileLinkPosition,
  resolveInlineCodeFileTarget,
  resolveWorkspaceMarkdownTarget,
  slugifyMarkdownHeading,
  type WorkspaceMarkdownTarget,
} from "./fileLinkParser";
export { mapMarkdownProseOutsideCode } from "./markdownCodeScanner";
export {
  codeFenceMetaRemarkPlugin,
  type GfmAlertKind,
  gfmAlertRemarkPlugin,
  windowsFileLinkRemarkPlugin,
} from "./remarkPlugins";
