/**
 * Stateful Form <-> JSON controller hook for `ExternalMcpFormDialogBody`.
 * Manages masked secret snapshots, bidirectional mode switching, validation,
 * and single/batch submission with stale-response and double-submit protection.
 */
import type {
  CreateExternalMcpServerInput,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import { isEqual } from "es-toolkit";
import type { TFunction } from "i18next";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import i18n, { extractErrorMessage } from "@/i18n";
import {
  type ExternalMcpBatchCreateResult,
  formatBatchCreateOutcomeError,
  formatMcpJsonPasteError,
} from "./ExternalMcpJsonPasteFields";
import {
  buildCreateExternalMcpInput,
  buildUpdateExternalMcpInput,
  type ExternalMcpFormDraft,
  validateExternalMcpDraft,
} from "./mcpHelpers";
import {
  EMPTY_MCP_SECRET_SNAPSHOT,
  hasMeaningfulMcpDraftContent,
  type McpSecretSnapshot,
  parseMaskedMcpSnippetToDraft,
  parseMcpJsonSnippet,
  pruneCreatedMcpJsonEntries,
  resolveMaskedCreateBatch,
  serializeMcpDraftToMaskedJson,
} from "./mcpJsonPaste";

export type ExternalMcpFormInputMode = "form" | "json";

export interface UseExternalMcpFormControllerParams {
  mode: "create" | "edit";
  initialDraft: ExternalMcpFormDraft;
  initialInputMode: ExternalMcpFormInputMode;
  editingServerId?: string;
  submitting: boolean;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitCreateBatch?: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
  onSubmitUpdate?: (input: UpdateExternalMcpServerInput) => void;
}

// Returns whether a secret snapshot currently tracks at least one masked secret slot.
export function hasSnapshotSecrets(snapshot: McpSecretSnapshot): boolean {
  return (
    snapshot.bearer !== null ||
    Boolean(snapshot.oauthClientSecret) ||
    snapshot.envByUpperName.size > 0 ||
    snapshot.headerByLowerName.size > 0
  );
}

// Computes initial JSON view state when the dialog opens directly in JSON mode.
function buildInitialJsonState(
  mode: "create" | "edit",
  initialInputMode: ExternalMcpFormInputMode,
  initialDraft: ExternalMcpFormDraft,
): { rawJson: string; snapshot: McpSecretSnapshot; baseline: string | null } {
  if (
    initialInputMode === "json" &&
    (mode === "edit" || hasMeaningfulMcpDraftContent(initialDraft))
  ) {
    const serialized = serializeMcpDraftToMaskedJson(initialDraft);
    return {
      rawJson: serialized.json,
      snapshot: serialized.snapshot,
      baseline: serialized.json,
    };
  }
  return { rawJson: "", snapshot: EMPTY_MCP_SECRET_SNAPSHOT, baseline: null };
}

// Runs a JSON-mode batch creation request with stale-response and double-submit protection.
function dispatchBatchCreate(params: {
  inputs: CreateExternalMcpServerInput[];
  onSubmitCreateBatch: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
  submitGenRef: React.RefObject<number>;
  submittingRef: React.RefObject<boolean>;
  mountedRef: React.RefObject<boolean>;
  setRawJson: React.Dispatch<React.SetStateAction<string>>;
  setJsonValidationError: (msg: string | null) => void;
}): void {
  const {
    inputs,
    onSubmitCreateBatch,
    submitGenRef,
    submittingRef,
    mountedRef,
    setRawJson,
    setJsonValidationError,
  } = params;
  submittingRef.current = true;
  const submitGen = ++submitGenRef.current;
  void onSubmitCreateBatch(inputs)
    .then((outcome) => {
      if (!mountedRef.current || submitGenRef.current !== submitGen) return;
      if (
        outcome.status === "completed" &&
        outcome.createdNames.length > 0 &&
        outcome.failed.length > 0
      ) {
        setRawJson((prev) =>
          pruneCreatedMcpJsonEntries(prev, outcome.createdNames),
        );
      }
      const message = formatBatchCreateOutcomeError(outcome, i18n.t);
      if (message) setJsonValidationError(message);
    })
    .catch((error) => {
      if (!mountedRef.current || submitGenRef.current !== submitGen) return;
      setJsonValidationError(
        i18n.t("extensions.mcp.form.batchCreateFailed", {
          failed: extractErrorMessage(error) ?? String(error),
        }),
      );
    })
    .finally(() => {
      if (submitGenRef.current === submitGen) {
        submittingRef.current = false;
      }
    });
}

// Validates and submits JSON-mode edits or batch creations while preserving masked secrets.
function submitJsonModeForm(params: {
  mode: "create" | "edit";
  editingServerId?: string;
  rawJson: string;
  secretSnapshot: McpSecretSnapshot;
  enabled: boolean;
  t: TFunction;
  submitGenRef: React.RefObject<number>;
  batchSubmittingRef: React.RefObject<boolean>;
  mountedRef: React.RefObject<boolean>;
  setRawJson: React.Dispatch<React.SetStateAction<string>>;
  setJsonValidationError: (msg: string | null) => void;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitCreateBatch?: (
    inputs: CreateExternalMcpServerInput[],
  ) => Promise<ExternalMcpBatchCreateResult>;
  onSubmitUpdate?: (input: UpdateExternalMcpServerInput) => void;
}): void {
  const {
    mode,
    editingServerId,
    rawJson,
    secretSnapshot,
    enabled,
    t,
    submitGenRef,
    batchSubmittingRef,
    mountedRef,
    setRawJson,
    setJsonValidationError,
    onSubmitCreate,
    onSubmitCreateBatch,
    onSubmitUpdate,
  } = params;

  if (mode === "edit") {
    const restored = parseMaskedMcpSnippetToDraft({
      rawInput: rawJson,
      snapshot: secretSnapshot,
      defaultEnabled: enabled,
      singleServerOnly: true,
    });
    if (!restored.ok) {
      setJsonValidationError(formatMcpJsonPasteError(restored, t));
      return;
    }
    const errKey = validateExternalMcpDraft(restored.draft);
    if (errKey) {
      setJsonValidationError(t(`extensions.mcp.form.${errKey}`));
      return;
    }
    setJsonValidationError(null);
    if (editingServerId && onSubmitUpdate) {
      onSubmitUpdate(
        buildUpdateExternalMcpInput(editingServerId, restored.draft),
      );
    }
    return;
  }

  const resolvedBatch = resolveMaskedCreateBatch({
    rawInput: rawJson,
    snapshot: secretSnapshot,
    defaultEnabled: enabled,
  });
  if (!resolvedBatch.ok) {
    setJsonValidationError(formatMcpJsonPasteError(resolvedBatch, t));
    return;
  }
  setJsonValidationError(null);
  if (onSubmitCreateBatch) {
    dispatchBatchCreate({
      inputs: resolvedBatch.inputs,
      onSubmitCreateBatch,
      submitGenRef,
      submittingRef: batchSubmittingRef,
      mountedRef,
      setRawJson,
      setJsonValidationError,
    });
  } else if (onSubmitCreate) {
    for (const item of resolvedBatch.inputs) {
      onSubmitCreate(item);
    }
  }
}

// Restores a Form draft from raw JSON text or reports a localized validation error.
function restoreDraftFromJsonInput(params: {
  mode: "create" | "edit";
  rawJson: string;
  secretSnapshot: McpSecretSnapshot;
  enabled: boolean;
  isMultiServerCreatePreview: boolean;
  t: TFunction;
  setDraft: (next: ExternalMcpFormDraft) => void;
  setSecretSnapshot: (next: McpSecretSnapshot) => void;
  setValidationErrorKey: (
    next: ReturnType<typeof validateExternalMcpDraft>,
  ) => void;
  setJsonValidationError: (next: string | null) => void;
  setInputMode: (next: ExternalMcpFormInputMode) => void;
}): void {
  const {
    mode,
    rawJson,
    secretSnapshot,
    enabled,
    isMultiServerCreatePreview,
    t,
    setDraft,
    setSecretSnapshot,
    setValidationErrorKey,
    setJsonValidationError,
    setInputMode,
  } = params;
  if (mode === "create" && (!rawJson.trim() || isMultiServerCreatePreview)) {
    setJsonValidationError(null);
    setInputMode("form");
    return;
  }
  const restored = parseMaskedMcpSnippetToDraft({
    rawInput: rawJson,
    snapshot: secretSnapshot,
    defaultEnabled: enabled,
    singleServerOnly: true,
  });
  if (!restored.ok) {
    setJsonValidationError(formatMcpJsonPasteError(restored, t));
    return;
  }
  setDraft(restored.draft);
  setSecretSnapshot(restored.snapshot);
  setValidationErrorKey(null);
  setJsonValidationError(null);
  setInputMode("form");
}

// Handles Form-mode validation and single create/update submission.
function submitStandardModeForm(params: {
  mode: "create" | "edit";
  editingServerId?: string;
  draft: ExternalMcpFormDraft;
  setValidationErrorKey: (
    next: ReturnType<typeof validateExternalMcpDraft>,
  ) => void;
  onSubmitCreate?: (input: CreateExternalMcpServerInput) => void;
  onSubmitUpdate?: (input: UpdateExternalMcpServerInput) => void;
}): void {
  const errKey = validateExternalMcpDraft(params.draft);
  if (errKey) {
    params.setValidationErrorKey(errKey);
    return;
  }
  params.setValidationErrorKey(null);
  if (
    params.mode === "edit" &&
    params.editingServerId &&
    params.onSubmitUpdate
  ) {
    params.onSubmitUpdate(
      buildUpdateExternalMcpInput(params.editingServerId, params.draft),
    );
  } else if (params.onSubmitCreate) {
    params.onSubmitCreate(buildCreateExternalMcpInput(params.draft));
  }
}

// Switches between Form and masked JSON mode while preserving stored secret snapshots.
function switchFormInputMode(params: {
  mode: "create" | "edit";
  inputMode: ExternalMcpFormInputMode;
  nextMode: ExternalMcpFormInputMode;
  draft: ExternalMcpFormDraft;
  setRawJson: (next: string) => void;
  setSecretSnapshot: (next: McpSecretSnapshot) => void;
  setJsonBaseline: (next: string | null) => void;
  setValidationErrorKey: (
    next: ReturnType<typeof validateExternalMcpDraft>,
  ) => void;
  setJsonValidationError: (next: string | null) => void;
  setInputMode: (next: ExternalMcpFormInputMode) => void;
  applyJsonToForm: () => void;
}): void {
  if (params.nextMode === params.inputMode) return;
  params.setValidationErrorKey(null);
  params.setJsonValidationError(null);
  if (params.nextMode === "json") {
    if (params.mode === "edit" || hasMeaningfulMcpDraftContent(params.draft)) {
      const serialized = serializeMcpDraftToMaskedJson(params.draft);
      params.setRawJson(serialized.json);
      params.setSecretSnapshot(serialized.snapshot);
      params.setJsonBaseline(serialized.json);
    }
    params.setInputMode("json");
    return;
  }
  params.applyJsonToForm();
}

// Tracks mount lifetime and monotonic submit generation for async JSON batch creates.
function useMountSubmitGuard() {
  const submitGenRef = useRef(0);
  const batchSubmittingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      submitGenRef.current += 1;
      batchSubmittingRef.current = false;
    };
  }, []);
  return { submitGenRef, batchSubmittingRef, mountedRef };
}

// Dispatches either JSON-mode or Form-mode validation and submission.
function dispatchFormSubmission(params: {
  controllerParams: UseExternalMcpFormControllerParams;
  isJsonMode: boolean;
  draft: ExternalMcpFormDraft;
  rawJson: string;
  secretSnapshot: McpSecretSnapshot;
  t: TFunction;
  submitGenRef: React.RefObject<number>;
  batchSubmittingRef: React.RefObject<boolean>;
  mountedRef: React.RefObject<boolean>;
  setRawJson: React.Dispatch<React.SetStateAction<string>>;
  setValidationErrorKey: (
    next: ReturnType<typeof validateExternalMcpDraft>,
  ) => void;
  setJsonValidationError: (next: string | null) => void;
}): void {
  if (params.controllerParams.submitting || params.batchSubmittingRef.current) {
    return;
  }
  if (params.isJsonMode) {
    submitJsonModeForm({
      ...params.controllerParams,
      rawJson: params.rawJson,
      secretSnapshot: params.secretSnapshot,
      enabled: params.draft.enabled,
      t: params.t,
      submitGenRef: params.submitGenRef,
      batchSubmittingRef: params.batchSubmittingRef,
      mountedRef: params.mountedRef,
      setRawJson: params.setRawJson,
      setJsonValidationError: params.setJsonValidationError,
    });
    return;
  }
  submitStandardModeForm({
    ...params.controllerParams,
    draft: params.draft,
    setValidationErrorKey: params.setValidationErrorKey,
  });
}

// Applies a draft patch while resetting incompatible OAuth auth when switching to legacy SSE.
function applyExternalMcpDraftPatch(
  prev: ExternalMcpFormDraft,
  patch: Partial<ExternalMcpFormDraft>,
): ExternalMcpFormDraft {
  const next = { ...prev, ...patch };
  return next.transportKind === "sse" && next.authKind === "oauth"
    ? { ...next, authKind: "none" }
    : next;
}

// Tracks Form/JSON state, secret snapshots, dirty status, and submit dispatch for ExternalMcpFormDialogBody.
export function useExternalMcpFormController(
  params: UseExternalMcpFormControllerParams,
) {
  const { mode, initialDraft, initialInputMode, submitting } = params;
  const { t } = useTranslation();
  const initialJsonState = useMemo(
    () => buildInitialJsonState(mode, initialInputMode, initialDraft),
    [initialDraft, initialInputMode, mode],
  );
  const [inputMode, setInputMode] =
    useState<ExternalMcpFormInputMode>(initialInputMode);
  const [draft, setDraft] = useState<ExternalMcpFormDraft>(initialDraft);
  const [rawJson, setRawJson] = useState(initialJsonState.rawJson);
  const [secretSnapshot, setSecretSnapshot] = useState<McpSecretSnapshot>(
    initialJsonState.snapshot,
  );
  const [jsonBaseline, setJsonBaseline] = useState<string | null>(
    initialJsonState.baseline,
  );
  const [validationErrorKey, setValidationErrorKey] =
    useState<ReturnType<typeof validateExternalMcpDraft>>(null);
  const [jsonValidationError, setJsonValidationError] = useState<string | null>(
    null,
  );
  const guard = useMountSubmitGuard();
  const isJsonMode = inputMode === "json";
  const parsedJsonPreview = useMemo(
    () =>
      isJsonMode && rawJson.trim().length > 0
        ? parseMcpJsonSnippet(rawJson, draft.enabled)
        : null,
    [draft.enabled, isJsonMode, rawJson],
  );
  const isDirty = useMemo(
    () =>
      !isEqual(draft, initialDraft) ||
      (isJsonMode && jsonBaseline !== null && rawJson !== jsonBaseline),
    [draft, initialDraft, isJsonMode, jsonBaseline, rawJson],
  );
  const applyJsonToForm = () =>
    restoreDraftFromJsonInput({
      mode,
      rawJson,
      secretSnapshot,
      enabled: draft.enabled,
      isMultiServerCreatePreview: Boolean(
        parsedJsonPreview?.ok && parsedJsonPreview.servers.length > 1,
      ),
      t,
      setDraft,
      setSecretSnapshot,
      setValidationErrorKey,
      setJsonValidationError,
      setInputMode,
    });

  return {
    inputMode,
    isJsonMode,
    draft,
    rawJson,
    secretSnapshot,
    validationErrorKey,
    jsonValidationError,
    parsedJsonPreview,
    canClickSubmit: !submitting && (mode !== "edit" || isDirty),
    validationError: isJsonMode
      ? jsonValidationError
      : validationErrorKey
        ? t(`extensions.mcp.form.${validationErrorKey}`)
        : null,
    patchDraft: (patch: Partial<ExternalMcpFormDraft>) => {
      setValidationErrorKey(null);
      setJsonValidationError(null);
      setDraft((prev) => applyExternalMcpDraftPatch(prev, patch));
    },
    applyJsonToForm,
    handleModeChange: (nextMode: ExternalMcpFormInputMode) =>
      switchFormInputMode({
        mode,
        inputMode,
        nextMode,
        draft,
        setRawJson,
        setSecretSnapshot,
        setJsonBaseline,
        setValidationErrorKey,
        setJsonValidationError,
        setInputMode,
        applyJsonToForm,
      }),
    handleSubmit: (event: React.FormEvent) => {
      event.preventDefault();
      dispatchFormSubmission({
        controllerParams: params,
        isJsonMode,
        draft,
        rawJson,
        secretSnapshot,
        t,
        ...guard,
        setRawJson,
        setValidationErrorKey,
        setJsonValidationError,
      });
    },
    handleRawJsonChange: (next: string) => {
      setJsonValidationError(null);
      setRawJson(next);
    },
  };
}
