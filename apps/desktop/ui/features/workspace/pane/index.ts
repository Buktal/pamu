/** Public facade for workspace Files, Changes, bounded read-only previews, and filesystem synchronization. */
export { WorkspaceChangesPane } from "@/features/workspace/changes";
export { useWorkspaceFileExternalSync } from "@/features/workspace/file-preview";

export { syncWorkbenchAfterCheckpointMutation } from "./checkpointWorkbenchSync";
export { WorkspaceFilesPane } from "./WorkspaceFilesPane";
export {
  WorkspaceSidePane,
  WorkspaceSidePaneView,
} from "./WorkspaceSidePane";
