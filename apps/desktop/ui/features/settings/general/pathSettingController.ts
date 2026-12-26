/**
 * Framework-agnostic generic path setting controller built on `zustand/vanilla`.
 * Centralizes draft/dirty tracking, monotonic stale-response guarding, native path picking,
 * persistence rollback, and host info refresh for Settings -> General path overrides without
 * requiring React or DOM rendering in unit tests.
 */
import { createStore, type StoreApi } from "zustand/vanilla";

export type PathSettingValidationResult<TErrorKey extends string> =
  { ok: true; value: string | null } | { ok: false; errorKey: TErrorKey };

export interface PathSettingState<TInfo, TErrorKey extends string> {
  draft: string;
  savedValue: string | null;
  isDirty: boolean;
  saving: boolean;
  picking: boolean;
  loadingInfo: boolean;
  info: TInfo | null;
  errorKey: TErrorKey | null;
  savedNotice: boolean;
}

export interface PathSettingControllerConfig<TInfo, TErrorKey extends string> {
  readSaved: () => string | null;
  validate: (raw: string) => PathSettingValidationResult<TErrorKey>;
  persist: (value: string | null) => Promise<boolean>;
  pickPath: () => Promise<string | null>;
  loadInfo: () => Promise<TInfo>;
  saveFailedErrorKey: TErrorKey;
  /** When false, picking a directory updates the draft until the user explicitly clicks Save. */
  commitOnPick?: boolean;
}

export interface PathSettingController<TInfo, TErrorKey extends string> {
  getState: () => PathSettingState<TInfo, TErrorKey>;
  subscribe: (listener: () => void) => () => void;
  setDraft: (value: string) => void;
  syncSaved: (savedValue: string | null) => void;
  refreshInfo: () => Promise<TInfo | null>;
  save: () => Promise<boolean>;
  browse: () => Promise<boolean>;
  reset: () => Promise<boolean>;
}

// Computes whether a draft string differs from the saved value after boundary normalization.
function computeIsDirty<TErrorKey extends string>(
  draft: string,
  savedValue: string | null,
  validate: (raw: string) => PathSettingValidationResult<TErrorKey>,
): boolean {
  const checked = validate(draft);
  return checked.ok ? checked.value !== savedValue : true;
}

// Builds the rollback state patch applied when host settings persistence fails or rejects.
function buildFailurePatch<TInfo, TErrorKey extends string>(
  draft: string,
  currentSaved: string | null,
  config: PathSettingControllerConfig<TInfo, TErrorKey>,
): Partial<PathSettingState<TInfo, TErrorKey>> {
  return {
    saving: false,
    savedValue: currentSaved,
    isDirty: computeIsDirty(draft, currentSaved, config.validate),
    errorKey: config.saveFailedErrorKey,
    savedNotice: false,
  };
}

// Persists one validated path value, updates draft/saved state, and refreshes host info on success.
async function commitValidatedPathValue<TInfo, TErrorKey extends string>(
  store: StoreApi<PathSettingState<TInfo, TErrorKey>>,
  config: PathSettingControllerConfig<TInfo, TErrorKey>,
  refreshInfo: () => Promise<TInfo | null>,
  value: string | null,
  nextDraftOnSuccess: string,
): Promise<boolean> {
  store.setState({ saving: true, errorKey: null, savedNotice: false });
  try {
    const ok = await config.persist(value);
    const currentSaved = config.readSaved();
    if (!ok) {
      store.setState(
        buildFailurePatch(store.getState().draft, currentSaved, config),
      );
      return false;
    }
    store.setState({
      saving: false,
      savedValue: currentSaved,
      draft: nextDraftOnSuccess,
      isDirty: false,
      errorKey: null,
      savedNotice: true,
    });
    await refreshInfo();
    return true;
  } catch {
    store.setState(
      buildFailurePatch(store.getState().draft, config.readSaved(), config),
    );
    return false;
  }
}

// Runs native path picking, validates the chosen value, and commits immediately when valid.
async function runPathBrowseFlow<TInfo, TErrorKey extends string>(
  store: StoreApi<PathSettingState<TInfo, TErrorKey>>,
  config: PathSettingControllerConfig<TInfo, TErrorKey>,
  commitValue: (
    value: string | null,
    nextDraftOnSuccess: string,
  ) => Promise<boolean>,
): Promise<boolean> {
  const current = store.getState();
  if (current.saving || current.picking) return false;
  store.setState({ picking: true, errorKey: null, savedNotice: false });

  let picked: string | null = null;
  try {
    picked = await config.pickPath();
  } catch {
    store.setState({ picking: false, errorKey: config.saveFailedErrorKey });
    return false;
  }

  store.setState({ picking: false });
  if (picked === null) return false;

  const validated = config.validate(picked);
  if (!validated.ok) {
    store.setState({
      draft: picked,
      isDirty: true,
      errorKey: validated.errorKey,
      savedNotice: false,
    });
    return false;
  }

  const nextDraft = validated.value ?? "";
  store.setState({
    draft: nextDraft,
    isDirty: computeIsDirty(
      nextDraft,
      store.getState().savedValue,
      config.validate,
    ),
  });
  if (config.commitOnPick === false) {
    return true;
  }
  return commitValue(validated.value, nextDraft);
}

// Creates a framework-agnostic store controller managing validation, picking, save/rollback, and info refresh.
export function createPathSettingController<TInfo, TErrorKey extends string>(
  config: PathSettingControllerConfig<TInfo, TErrorKey>,
): PathSettingController<TInfo, TErrorKey> {
  const initialSaved = config.readSaved();
  const store = createStore<PathSettingState<TInfo, TErrorKey>>(() => ({
    draft: initialSaved ?? "",
    savedValue: initialSaved,
    isDirty: false,
    saving: false,
    picking: false,
    loadingInfo: false,
    info: null,
    errorKey: null,
    savedNotice: false,
  }));

  let infoRequestSeq = 0;

  // Refreshes host-resolved info, discarding any response superseded by a newer request.
  const refreshInfo = async (): Promise<TInfo | null> => {
    const seq = ++infoRequestSeq;
    store.setState({ loadingInfo: true });
    try {
      const info = await config.loadInfo();
      if (seq === infoRequestSeq) {
        store.setState({ info, loadingInfo: false });
      }
      return info;
    } catch {
      if (seq === infoRequestSeq) {
        store.setState({ loadingInfo: false });
      }
      return null;
    }
  };

  const commitValue = (
    value: string | null,
    nextDraftOnSuccess: string,
  ): Promise<boolean> =>
    commitValidatedPathValue(
      store,
      config,
      refreshInfo,
      value,
      nextDraftOnSuccess,
    );

  return {
    getState: () => store.getState(),
    subscribe: (listener) => store.subscribe(listener),
    setDraft: (value) => {
      store.setState({
        draft: value,
        isDirty: computeIsDirty(
          value,
          store.getState().savedValue,
          config.validate,
        ),
        errorKey: null,
        savedNotice: false,
      });
    },
    syncSaved: (savedValue) => {
      const current = store.getState();
      if (savedValue === current.savedValue) return;
      const nextDraft = current.isDirty ? current.draft : (savedValue ?? "");
      store.setState({
        savedValue,
        draft: nextDraft,
        isDirty: computeIsDirty(nextDraft, savedValue, config.validate),
      });
    },
    refreshInfo,
    save: async () => {
      const current = store.getState();
      if (current.saving || current.picking) return false;
      const validated = config.validate(current.draft);
      if (!validated.ok) {
        store.setState({ errorKey: validated.errorKey, savedNotice: false });
        return false;
      }
      return commitValue(validated.value, validated.value ?? "");
    },
    browse: () => runPathBrowseFlow(store, config, commitValue),
    reset: async () => {
      const current = store.getState();
      if (current.saving || current.picking) return false;
      return commitValue(null, "");
    },
  };
}
