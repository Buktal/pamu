/**
 * Narrow facade for provider instance configuration forms, driver field schema, and draft persistence helpers.
 */
export {
  type AddInstanceDraft,
  type AddInstanceValidationError,
  buildDriverConfigFromDraft,
  compileCreateInstanceInput,
  createEnvVarDraftRows,
  createInitialAddDraft,
  createInstanceFormDraft,
  DRIVER_FIELD_SCHEMA,
  type DriverFieldDescriptor,
  type DriverFieldId,
  type DriverFieldKind,
  type DriverFieldSection,
  type DriverSchemaDefinition,
  type DriverStringFieldId,
  type EditInstanceValidationError,
  type EnvVarDraftRow,
  getDriverAddFields,
  getDriverEditConfigFields,
  getDriverExecutableField,
  isValidOptionalServerUrl,
  normalizeCustomModels,
  normalizeLiteralCommandArgs,
  type ProviderInstanceFormDraft,
  validateAddInstanceDraft,
  validateEditInstanceDraft,
} from "./driverFieldSchema";
export {
  ProviderConfigForm,
  type ProviderConfigFormProps,
} from "./ProviderConfigForm";
export {
  compileEnvVarPatches,
  compileUpdateInstanceInput,
  isInstanceDraftDirty,
  persistDraftBeforeAction,
} from "./providerFormModel";
export {
  type ProviderInstanceFormController,
  shouldSyncInstanceFormDraft,
  type UseProviderInstanceFormOptions,
  useProviderInstanceForm,
} from "./useProviderInstanceForm";
