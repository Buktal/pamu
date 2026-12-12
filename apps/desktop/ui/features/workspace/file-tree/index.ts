/**
 * Narrow facade for the workspace file tree, reveal store, path search bar, and tree controller.
 */
export { FileTreeToggleButton } from "./FileTreeToggleButton";
export type { GitFileStatusKind } from "./fileTreeModel";
export {
  fileTreeRevealStore,
  useFileTreeRevealStore,
} from "./fileTreeRevealStore";
export { useWorkspaceFileTree } from "./useWorkspaceFileTree";
export { WorkspaceFileSearchBar } from "./WorkspaceFileSearchBar";
export { WorkspaceFileTree } from "./WorkspaceFileTree";
export {
  createWorkspaceFileTreeController,
  type WorkspaceFileTreeController,
  type WorkspaceFileTreeControllerState,
  type WorkspaceFileTreeTransport,
} from "./workspaceFileTreeController";
