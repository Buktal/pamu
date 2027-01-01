/**
 * Public entry point for Settings -> Archive Management and its pure utility helpers.
 */
export { ArchiveManagementSection } from "./ArchiveManagementSection";
export {
  ARCHIVE_WORKSPACE_FILTER_ALL,
  buildArchiveWorkspaceOptions,
  buildArchiveWorkspaceOptionsFromCounts,
  collectArchiveWorkspaceGroupKeys,
  collectArchiveWorkspaceGroupKeysFromCounts,
  createArchiveGroupExpansionState,
  formatArchiveTimestamp,
  groupArchivedThreadsByWorkspace,
  isArchiveGroupExpanded,
  reconcileArchiveGroupExpansionState,
  resolveArchiveGroupExpanded,
  resolveArchiveWorkspaceFilter,
  shouldAutoExpandArchiveGroup,
  shouldClearSearchOnEscape,
  toggleArchiveGroupExpansion,
} from "./archiveUtils";
