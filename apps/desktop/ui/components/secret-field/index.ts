/**
 * Narrow facade for the shared zero-echo `SecretField` editor and 3-state patch model.
 */

export { SecretField } from "./SecretField";
export {
  beginReplaceSecret,
  cancelSecretEdit,
  compileSecretFieldPatch,
  createSecretFieldDraft,
  markClearSecret,
  type SecretEditMode,
  type SecretFieldDraft,
  updateSecretInputValue,
} from "./secretFieldModel";
