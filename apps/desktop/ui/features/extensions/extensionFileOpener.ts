/**
 * Shared helpers for resolving and opening workspace or allowlisted user-global
 * extension files (project rules and skills) in the user's external editor.
 */
import { openInExternalEditor } from "@/agent/shell";
import { appToast } from "@/state";

export type OpenExtensionFileTarget =
  { workspaceId: string; relativePath: string } | { userExtensionPath: string };

// Opens the original file in the user's preferred external editor (falling back to OS default) without changing navigation.
export async function openWorkspaceExtensionFile(
  params: Parameters<typeof openInExternalEditor>[0],
): Promise<void> {
  try {
    await openInExternalEditor(params);
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.openExternalEditorFailed");
  }
}

// Resolves an open-in-external-editor target for workspace or allowlisted user-global extension files.
export function resolveExtensionFileTarget(params: {
  scope: string;
  workspaceId: string | null;
  relativePath: string | null;
  displayPath: string | null;
}): OpenExtensionFileTarget | null {
  if (params.workspaceId && params.relativePath) {
    return {
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
    };
  }
  const trimmedDisplayPath = params.displayPath?.trim();
  if (params.scope === "user_global" && trimmedDisplayPath) {
    return { userExtensionPath: trimmedDisplayPath };
  }
  return null;
}
