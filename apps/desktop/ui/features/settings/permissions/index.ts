/**
 * Public entry point for the Settings -> Permissions command rule manager.
 */

export { PermissionsSettingsSection } from "./PermissionsSettingsSection";
export {
  buildWorkspaceRuleScopes,
  filterWorkspaceCommandRules,
  validateCommandRulePattern,
} from "./permissionRulesModel";
