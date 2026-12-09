/**
 * Navigates from Settings -> Rules & Skills directly into Pamu's built-in workspace file editor
 * for the selected workspace rule or `SKILL.md` file.
 */
import { useWorkspaceFileEditorStore } from "@/features/workspace-pane/file-editor";
import { useLayoutStore, useNavigationStore } from "@/state";

export interface OpenWorkspaceExtensionFileParams {
  workspaceId: string;
  relativePath: string;
  worktreePath?: string | null;
}

// Switches to the target workspace, opens the right Files pane, and loads the original file in CodeMirror.
export async function openWorkspaceFileInEditor(
  params: OpenWorkspaceExtensionFileParams,
): Promise<void> {
  const nav = useNavigationStore.getState();
  nav.selectWorkspace(params.workspaceId);
  nav.setActiveView("home");
  useLayoutStore.getState().openSidePaneTab("files");
  await useWorkspaceFileEditorStore.getState().openFileTab({
    workspaceId: params.workspaceId,
    relativePath: params.relativePath,
    worktreePath: params.worktreePath ?? null,
  });
}
