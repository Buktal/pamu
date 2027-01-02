/**
 * Public entry facade for Settings -> Skills management components and controller hook.
 */

export { RemoteSkillInstallDialog } from "./RemoteSkillInstallDialog";
export {
  type PendingSkillConflict,
  SkillConflictDialog,
  SkillDetailDialog,
  SkillUninstallDialog,
} from "./SkillDialogs";
export { SkillImportMenu } from "./SkillImportMenu";
export { SkillRow } from "./SkillRow";
export {
  executeRemoteSkillInstall,
  formatSkillInstallCount,
  type RemoteSkillInstallMode,
  type RemoteSkillRepoInput,
} from "./useRemoteSkillInstall";
export { useSkillManagement } from "./useSkillManagement";
