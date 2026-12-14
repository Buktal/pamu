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
} from "./driverFieldSchema";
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

// Syncs form draft when switching instances or while clean; preserves unsaved edits on same-instance toggles.
export function shouldSyncInstanceFormDraft(params: {
  previousInstanceId: string;
  nextInstanceId: string;
  isDirty: boolean;
}): boolean {
  return params.previousInstanceId !== params.nextInstanceId || !params.isDirty;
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
  const prevInstanceIdRef = useRef(instance.id);
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;

  useEffect(() => {
    const shouldSync = shouldSyncInstanceFormDraft({
      previousInstanceId: prevInstanceIdRef.current,
      nextInstanceId: instance.id,
      isDirty: isDirtyRef.current,
    });
    prevInstanceIdRef.current = instance.id;
    if (shouldSync) {
      setDraft(createInstanceFormDraft(instance));
    }
  }, [instance]);

  const validationError = useMemo(
    () => validateEditInstanceDraft(instance.driver, draft),
    [instance.driver, draft],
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
          onSaved: (saved) => setDraft(createInstanceFormDraft(saved)),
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
