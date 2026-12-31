/**
 * Lifecycle hook encapsulating Provider Instance edit-form state, dirty tracking,
 * schema-driven validation, save-and-recheck submission, reset, and pre-action draft persistence
 * (used by Antigravity OAuth login).
 */

import type {
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { isEqual } from "es-toolkit";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import i18n from "@/i18n";
import { appToast } from "@/state";
import {
  createInstanceFormDraft,
  type EditInstanceValidationError,
  type EnvVarDraftRow,
  type ProviderInstanceFormDraft,
  validateEditInstanceDraft,
} from "./providerFieldSchema";
import {
  compileUpdateInstanceInput,
  isInstanceDraftDirty,
  persistDraftBeforeAction,
} from "./providerFormModel";

export interface UseProviderInstanceFormOptions {
  instance: ProviderInstanceConfig;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onRecheck: (instanceId: string) => Promise<void>;
}

export interface ProviderInstanceFormController {
  draft: ProviderInstanceFormDraft;
  setDraft: Dispatch<SetStateAction<ProviderInstanceFormDraft>>;
  isDirty: boolean;
  urlInvalid: boolean;
  validationError: EditInstanceValidationError | null;
  saving: boolean;
  handleSave: (
    transformDraft?: (
      current: ProviderInstanceFormDraft,
    ) => ProviderInstanceFormDraft,
  ) => Promise<ProviderInstanceConfig | null>;
  handleResetDraft: () => void;
  runWithSavedDraft: (
    action: (saved: ProviderInstanceConfig) => Promise<void>,
  ) => Promise<void>;
}

// Compares two env draft rows by persisted value/secret fields while ignoring synthetic `rowId`.
function isSameEnvDraftContent(
  left: EnvVarDraftRow,
  right: EnvVarDraftRow,
): boolean {
  return (
    left.name === right.name &&
    left.sensitive === right.sensitive &&
    left.value === right.value &&
    left.hasStoredSecret === right.hasStoredSecret &&
    left.secretMode === right.secretMode
  );
}

// Merges externally persisted `environment` changes (such as ACP `env_var` saves) into a dirty draft.
function mergeExternalEnvironment(params: {
  previousInstance: ProviderInstanceConfig;
  nextInstance: ProviderInstanceConfig;
  currentRows: readonly EnvVarDraftRow[];
}): EnvVarDraftRow[] {
  const { previousInstance, nextInstance, currentRows } = params;
  const prevByName = new Map(
    previousInstance.environment.map((entry) => [entry.name, entry]),
  );
  const nextByName = new Map(
    nextInstance.environment.map((entry) => [entry.name, entry]),
  );
  const prevDraftByName = new Map(
    createInstanceFormDraft(previousInstance).environment.map((row) => [
      row.name,
      row,
    ]),
  );
  const nextDraftByName = new Map(
    createInstanceFormDraft(nextInstance).environment.map((row) => [
      row.name,
      row,
    ]),
  );

  const merged: EnvVarDraftRow[] = [];
  for (const row of currentRows) {
    const prevEntry = prevByName.get(row.name);
    const nextEntry = nextByName.get(row.name);
    if (!nextEntry) {
      const prevBaseline = prevDraftByName.get(row.name);
      if (
        prevEntry &&
        prevBaseline &&
        isSameEnvDraftContent(row, prevBaseline)
      ) {
        continue;
      }
      merged.push(row);
      continue;
    }
    if (!isEqual(prevEntry, nextEntry)) {
      const fresh = nextDraftByName.get(row.name);
      if (fresh) merged.push(fresh);
      continue;
    }
    merged.push(row);
  }

  for (const entry of nextInstance.environment) {
    if (prevByName.has(entry.name)) continue;
    if (merged.some((row) => row.name === entry.name)) continue;
    const fresh = nextDraftByName.get(entry.name);
    if (fresh) merged.push(fresh);
  }
  return merged;
}

// Reconciles local draft state against live instance updates: resets on switch or clean toggle,
// and preserves unsaved edits while merging external `enabled`, `customModels`, and `environment` updates.
export function reconcileInstanceFormDraft(params: {
  previousInstance: ProviderInstanceConfig;
  nextInstance: ProviderInstanceConfig;
  currentDraft: ProviderInstanceFormDraft;
}): ProviderInstanceFormDraft {
  const { previousInstance, nextInstance, currentDraft } = params;
  if (previousInstance.id !== nextInstance.id) {
    return createInstanceFormDraft(nextInstance);
  }
  const wasDirty = isInstanceDraftDirty(previousInstance, currentDraft);
  if (!wasDirty) {
    return createInstanceFormDraft(nextInstance);
  }
  let nextDraft = currentDraft;
  if (nextDraft.enabled !== nextInstance.enabled) {
    nextDraft = { ...nextDraft, enabled: nextInstance.enabled };
  }
  if (
    !isEqual(
      previousInstance.config.customModels,
      nextInstance.config.customModels,
    )
  ) {
    nextDraft = {
      ...nextDraft,
      customModels: nextInstance.config.customModels.map((model) => ({
        ...model,
        effortLevels: [...model.effortLevels],
      })),
    };
  }
  if (!isEqual(previousInstance.environment, nextInstance.environment)) {
    nextDraft = {
      ...nextDraft,
      environment: mergeExternalEnvironment({
        previousInstance,
        nextInstance,
        currentRows: nextDraft.environment,
      }),
    };
  }
  return nextDraft;
}

// Manages editable draft state, dirty detection, validation, and host persistence for one Provider Instance.
export function useProviderInstanceForm({
  instance,
  onUpdate,
  onRecheck,
}: UseProviderInstanceFormOptions): ProviderInstanceFormController {
  const [draft, setDraft] = useState<ProviderInstanceFormDraft>(() =>
    createInstanceFormDraft(instance),
  );
  const [saving, setSaving] = useState(false);

  const isDirty = useMemo(
    () => isInstanceDraftDirty(instance, draft),
    [instance, draft],
  );
  const syncedInstanceRef = useRef(instance);

  useEffect(() => {
    const previousInstance = syncedInstanceRef.current;
    syncedInstanceRef.current = instance;
    if (previousInstance === instance) return;
    setDraft((currentDraft) =>
      reconcileInstanceFormDraft({
        previousInstance,
        nextInstance: instance,
        currentDraft,
      }),
    );
  }, [instance]);

  const acpSource =
    instance.config.providerKind === "acp" ? instance.config.source : undefined;
  const validationError = useMemo(
    () =>
      validateEditInstanceDraft(instance.providerKind, draft, { acpSource }),
    [acpSource, instance.providerKind, draft],
  );
  const urlInvalid = validationError === "provider.invalidServerUrl";

  // Compiles and saves the current draft (with optional commit-time transform), then re-probes.
  const handleSave = useCallback(
    async (
      transformDraft?: (
        current: ProviderInstanceFormDraft,
      ) => ProviderInstanceFormDraft,
    ): Promise<ProviderInstanceConfig | null> => {
      if (saving || validationError !== null) return null;
      setSaving(true);
      try {
        const effectiveDraft = transformDraft ? transformDraft(draft) : draft;
        const payload = compileUpdateInstanceInput(instance, effectiveDraft);
        const saved = await onUpdate(payload);
        if (saved) {
          syncedInstanceRef.current = saved;
          setDraft(createInstanceFormDraft(saved));
          try {
            await onRecheck(saved.id);
          } catch {
            // Preserve the resolved saved instance even when the follow-up probe fails.
          }
          return saved;
        }
        return null;
      } finally {
        setSaving(false);
      }
    },
    [draft, instance, onRecheck, onUpdate, saving, validationError],
  );

  // Discards unsaved local edits and restores the persisted instance configuration snapshot.
  const handleResetDraft = useCallback(() => {
    setDraft(createInstanceFormDraft(instance));
  }, [instance]);

  // Persists any unsaved changes before running a host action so backend calls never read stale config.
  const runWithSavedDraft = useCallback(
    async (action: (saved: ProviderInstanceConfig) => Promise<void>) => {
      if (saving) return;
      if (validationError !== null) {
        appToast.error(i18n.t(validationError));
        return;
      }
      setSaving(true);
      let ready = false;
      let savedInstance = instance;
      try {
        ready = await persistDraftBeforeAction({
          existing: instance,
          draft,
          onUpdate,
          onSaved: (saved) => {
            savedInstance = saved;
            syncedInstanceRef.current = saved;
            setDraft(createInstanceFormDraft(saved));
          },
        });
      } finally {
        setSaving(false);
      }
      if (ready) {
        await action(savedInstance);
      }
    },
    [draft, instance, onUpdate, saving, validationError],
  );

  return {
    draft,
    setDraft,
    isDirty,
    urlInvalid,
    validationError,
    saving,
    handleSave,
    handleResetDraft,
    runWithSavedDraft,
  };
}
