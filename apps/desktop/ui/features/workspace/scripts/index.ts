/**
 * Public exports for the workspace scripts feature domain.
 */
export { workspaceScriptsLocale } from "./i18n";
export { useWorkspaceScripts } from "./useWorkspaceScripts";
export { WorkspaceScriptsConfigureDialog } from "./WorkspaceScriptsConfigureDialog";
export { WorkspaceScriptTrustDialog } from "./WorkspaceScriptTrustDialog";
export {
  type RepoScriptTrustDecision,
  type RepoScriptTrustRequest,
  type RunWorkspaceScriptParams,
  requestRepoScriptTrustConfirmation,
  useWorkspaceScriptsStore,
} from "./workspaceScriptsStore";
