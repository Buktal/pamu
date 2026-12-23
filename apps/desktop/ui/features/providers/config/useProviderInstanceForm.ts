/**
 * Lifecycle hook encapsulating Provider Instance edit-form state, dirty tracking,
 * schema-driven validation, save-and-recheck submission, reset, and pre-action draft persistence
 * (used by Antigravity OAuth login and model refresh).
 */

import type {
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  createInstanceFormDraft,
  type EditInstanceValidationError,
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
  handleSave: () => Promise<void>;
  handleResetDraft: () => void;
  runWithSavedDraft: (action: () => Promise<void>) => Promise<void>;
}

// Reconciles local draft state against live instance updates: resets on switch or clean toggle,
// and preserves unsaved field edits while syncing external `enabled` changes so Save never reverts them.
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
  return currentDraft.enabled === nextInstance.enabled
    ? currentDraft
    : { ...currentDraft, enabled: nextInstance.enabled };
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

  const validationError = useMemo(
    () => validateEditInstanceDraft(instance.providerKind, draft),
    [instance.providerKind, draft],
  );
  const urlInvalid = validationError === "provider.invalidServerUrl";

  // Compiles and saves the current draft, refreshes the local form snapshot, and triggers a runtime probe.
  const handleSave = useCallback(async () => {
    if (saving || validationError !== null) return;
    setSaving(true);
    try {
      const payload = compileUpdateInstanceInput(instance, draft);
      const saved = await onUpdate(payload);
      if (saved) {
        syncedInstanceRef.current = saved;
        setDraft(createInstanceFormDraft(saved));
        await onRecheck(saved.id);
      }
    } finally {
      setSaving(false);
    }
  }, [draft, instance, onRecheck, onUpdate, saving, validationError]);

  // Discards unsaved local edits and restores the persisted instance configuration snapshot.
  const handleResetDraft = useCallback(() => {
    setDraft(createInstanceFormDraft(instance));
  }, [instance]);

  // Persists any unsaved changes before running an Antigravity host action so backend calls never read stale config.
  const runWithSavedDraft = useCallback(
    async (action: () => Promise<void>) => {
      if (saving) return;
      setSaving(true);
      let ready = false;
      try {
        ready = await persistDraftBeforeAction({
          existing: instance,
          draft,
          onUpdate,
          onSaved: (saved) => {
            syncedInstanceRef.current = saved;
            setDraft(createInstanceFormDraft(saved));
          },
        });
      } finally {
        setSaving(false);
      }
      if (ready) {
        await action();
      }
    },
    [draft, instance, onUpdate, saving],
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
