/**
 * State controller hook managing `SchedulesView` list filters, push create/edit mode,
 * `config | history` detail tabs, breadcrumb projection, template prefill, dirty tracking,
 * validation, and delete dialog.
 */

import type { ScheduledTask } from "@pamu/contracts";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  appToast,
  hasRichDraftTokens,
  persistStickyWorkspaceAndProviderPresets,
  resolveWorkspaceExecutionPreset,
  useSettingsStore,
} from "@/state";
import {
  buildScheduleFromDraft,
  createBlankEditorDraft,
  filterScheduledTasks,
  type ScheduleBreadcrumbItem,
  type ScheduleDetailTab,
  type ScheduleEditorDraft,
  type SchedulePromptComposerValue,
  type ScheduleStatusFilter,
  type ScheduleTemplateSpec,
  taskToEditorDraft,
} from "./schedulesModel";
import {
  reconcilePendingToggles,
  useScheduledTaskMutations,
  useScheduledTaskRunsQuery,
  useScheduledTasksQuery,
} from "./useSchedulesQueries";

const EMPTY_TASKS: readonly ScheduledTask[] = [];
const EMPTY_TOGGLING_IDS: ReadonlySet<string> = new Set();

export interface UseSchedulesControllerParams {
  defaultWorkspaceId: string | null;
  defaultInstanceId: string;
  defaultModelId: string | null;
  defaultReasoningEffort: string | null;
  resetNonce?: number;
  onBreadcrumbChange?: (
    items: readonly ScheduleBreadcrumbItem[] | null,
  ) => void;
  resolveWorkspaceDefaults?: (workspaceId: string | null) => {
    instanceId: string;
    permissionMode: import("@pamu/contracts").PermissionMode;
    modelId: string | null;
    reasoningEffort: string | null;
  };
  validateComposerBeforeSave?: (
    value: SchedulePromptComposerValue,
  ) => Promise<string | null>;
}

// Validates draft fields and returns either the API payload or a localized error message.
async function buildValidatedPayload(
  editorDraft: ScheduleEditorDraft,
  t: TFunction,
  validateComposerBeforeSave?: (
    value: SchedulePromptComposerValue,
  ) => Promise<string | null>,
) {
  if (!editorDraft.title.trim()) {
    return {
      ok: false as const,
      error: t("schedules.validationTitleRequired"),
    };
  }
  if (!editorDraft.composer.workspaceId) {
    return {
      ok: false as const,
      error: t("schedules.validationWorkspaceRequired"),
    };
  }
  const hasPrompt =
    editorDraft.composer.prompt.trim().length > 0 ||
    hasRichDraftTokens(editorDraft.composer.richDraft);
  if (!hasPrompt) {
    return {
      ok: false as const,
      error: t("schedules.validationPromptRequired"),
    };
  }
  const scheduleBuilt = buildScheduleFromDraft(editorDraft, Date.now());
  if (!scheduleBuilt.ok) {
    return { ok: false as const, error: t(scheduleBuilt.errorKey) };
  }
  if (validateComposerBeforeSave) {
    const composerError = await validateComposerBeforeSave(
      editorDraft.composer,
    );
    if (composerError) {
      return { ok: false as const, error: composerError };
    }
  }
  return {
    ok: true as const,
    payload: {
      workspaceId: editorDraft.composer.workspaceId,
      title: editorDraft.title.trim(),
      prompt: editorDraft.composer.prompt,
      richPromptJson: editorDraft.composer.richDraft?.editorStateJson ?? null,
      references: editorDraft.composer.richDraft?.references ?? [],
      schedule: scheduleBuilt.schedule,
      destinationMode: editorDraft.destinationMode,
      worktreeConfig: editorDraft.composer.worktreeConfig,
      instanceId: editorDraft.composer.instanceId,
      modelId: editorDraft.composer.modelId,
      reasoningEffort: editorDraft.composer.reasoningEffort,
      permissionMode: editorDraft.composer.permissionMode,
      gateCommand: editorDraft.gateCommand.trim() || null,
      enabled: editorDraft.enabled,
    },
  };
}

// Manages list filtering state and derived filtered tasks for `SchedulesView`.
function useScheduleListFilters(tasks: readonly ScheduledTask[]) {
  const [searchQuery, setSearchQuery] = useState("");
  const [workspaceFilter, setWorkspaceFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<ScheduleStatusFilter>("all");
  const enabledCount = useMemo(
    () => tasks.filter((task) => task.enabled).length,
    [tasks],
  );
  const filteredTasks = useMemo(
    () =>
      filterScheduledTasks(tasks, searchQuery, workspaceFilter, statusFilter),
    [searchQuery, statusFilter, tasks, workspaceFilter],
  );
  return {
    searchQuery,
    setSearchQuery,
    workspaceFilter,
    setWorkspaceFilter,
    statusFilter,
    setStatusFilter,
    enabledCount,
    filteredTasks,
  };
}

// Builds a new blank or template-prefilled schedule draft seeded with workspace presets.
export function buildInitialScheduleDraft(
  params: UseSchedulesControllerParams,
  template: ScheduleTemplateSpec | undefined,
  t: TFunction,
): ScheduleEditorDraft {
  const wsDefaults = params.resolveWorkspaceDefaults?.(
    params.defaultWorkspaceId,
  );
  const settings = useSettingsStore.getState().settings;
  const fallbackPreset = wsDefaults
    ? null
    : resolveWorkspaceExecutionPreset({
        workspace: null,
        fallbackInstanceId: params.defaultInstanceId,
        enabledInstanceIds: new Set(
          Object.values(settings.providerInstances)
            .filter((instance) => instance.enabled)
            .map((instance) => instance.id),
        ),
        settings,
      });
  return createBlankEditorDraft({
    workspaceId: params.defaultWorkspaceId,
    instanceId: wsDefaults?.instanceId ?? params.defaultInstanceId,
    permissionMode:
      wsDefaults?.permissionMode ?? fallbackPreset?.permissionMode ?? "ask",
    modelId: wsDefaults ? wsDefaults.modelId : params.defaultModelId,
    reasoningEffort: wsDefaults
      ? wsDefaults.reasoningEffort
      : params.defaultReasoningEffort,
    template: template
      ? {
          title: t(template.titleKey),
          prompt: t(template.promptKey),
          timeOfDay: template.timeOfDay,
          weekdays: template.weekdays,
          gateCommand: template.gateCommand,
        }
      : undefined,
  });
}

// Validates and persists a schedule draft, updating workspace defaults when creating a new task.
export async function saveScheduleDraft(params: {
  editorDraft: ScheduleEditorDraft;
  mutations: ReturnType<typeof useScheduledTaskMutations>;
  queryClient: QueryClient;
  validateComposerBeforeSave?: (
    value: SchedulePromptComposerValue,
  ) => Promise<string | null>;
  t: TFunction;
}): Promise<{ ok: true; saved: ScheduledTask } | { ok: false; error: string }> {
  const { editorDraft, mutations, queryClient, validateComposerBeforeSave, t } =
    params;
  const validated = await buildValidatedPayload(
    editorDraft,
    t,
    validateComposerBeforeSave,
  );
  if (!validated.ok) {
    return validated;
  }
  const isCreating = !editorDraft.id;
  const saved = editorDraft.id
    ? await mutations.updateMutation.mutateAsync({
        id: editorDraft.id,
        ...validated.payload,
      })
    : await mutations.createMutation.mutateAsync(validated.payload);
  if (isCreating) {
    await persistStickyWorkspaceAndProviderPresets({
      workspaceId: saved.workspaceId,
      instanceId: saved.instanceId,
      modelId: saved.modelId,
      permissionMode: saved.permissionMode,
      reasoningEffort: saved.reasoningEffort,
      updateWorkspace: true,
      updateProviderPermission: true,
      updateProviderModelAndEffort: true,
      queryClient,
    });
  }
  appToast.success(
    editorDraft.id ? t("schedules.savedToast") : t("schedules.createdToast"),
  );
  return { ok: true, saved };
}

// Executes one validated schedule save guarded by re-entry ref and generation checks.
async function executeValidatedScheduleSave(params: {
  editorDraft: ScheduleEditorDraft | null;
  mutations: ReturnType<typeof useScheduledTaskMutations>;
  queryClient: ReturnType<typeof useQueryClient>;
  validateComposerBeforeSave?: UseSchedulesControllerParams["validateComposerBeforeSave"];
  t: TFunction;
  validatingSaveRef: React.RefObject<boolean>;
  editorGenRef: React.RefObject<number>;
  mountedRef: React.RefObject<boolean>;
  setIsValidatingSave: (next: boolean) => void;
  setFormError: (next: string | null) => void;
  setEditorDraft: (next: ScheduleEditorDraft) => void;
  setInitialSnapshot: (next: string) => void;
  setEditorNonce: React.Dispatch<React.SetStateAction<number>>;
}): Promise<void> {
  const {
    editorDraft,
    mutations,
    validatingSaveRef,
    editorGenRef,
    mountedRef,
  } = params;
  if (
    !editorDraft ||
    validatingSaveRef.current ||
    mutations.createMutation.isPending ||
    mutations.updateMutation.isPending
  ) {
    return;
  }
  const myGen = editorGenRef.current;
  validatingSaveRef.current = true;
  params.setIsValidatingSave(true);
  params.setFormError(null);
  try {
    const result = await saveScheduleDraft({
      editorDraft,
      mutations,
      queryClient: params.queryClient,
      validateComposerBeforeSave: params.validateComposerBeforeSave,
      t: params.t,
    });
    if (!mountedRef.current || editorGenRef.current !== myGen) return;
    if (!result.ok) {
      params.setFormError(result.error);
      return;
    }
    const nextDraft = taskToEditorDraft(result.saved);
    params.setEditorDraft(nextDraft);
    params.setInitialSnapshot(JSON.stringify(nextDraft));
    params.setEditorNonce((n) => n + 1);
  } catch (error) {
    if (!mountedRef.current || editorGenRef.current !== myGen) return;
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
  } finally {
    if (editorGenRef.current === myGen) {
      validatingSaveRef.current = false;
      if (mountedRef.current) params.setIsValidatingSave(false);
    }
  }
}

// Manages create/edit draft state, dirty comparison, and validated save persistence.
function useScheduleEditorState(
  params: UseSchedulesControllerParams,
  mutations: ReturnType<typeof useScheduledTaskMutations>,
  t: TFunction,
) {
  const queryClient = useQueryClient();
  const [editorDraft, setEditorDraft] = useState<ScheduleEditorDraft | null>(
    null,
  );
  const [initialSnapshot, setInitialSnapshot] = useState("");
  const [editorNonce, setEditorNonce] = useState(0);
  const [detailTab, setDetailTab] = useState<ScheduleDetailTab>("config");
  const [formError, setFormError] = useState<string | null>(null);
  const [isValidatingSave, setIsValidatingSave] = useState(false);
  const validatingSaveRef = useRef(false);
  const editorGenRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isDirty = useMemo(
    () =>
      editorDraft !== null && JSON.stringify(editorDraft) !== initialSnapshot,
    [editorDraft, initialSnapshot],
  );

  const openCreate = useCallback(
    (template?: ScheduleTemplateSpec) => {
      editorGenRef.current += 1;
      validatingSaveRef.current = false;
      setIsValidatingSave(false);
      const draft = buildInitialScheduleDraft(params, template, t);
      setEditorDraft(draft);
      setInitialSnapshot(template ? "" : JSON.stringify(draft));
      setEditorNonce((n) => n + 1);
      setDetailTab("config");
      setFormError(null);
    },
    [params, t],
  );

  const openEdit = useCallback(
    (task: ScheduledTask, tab: ScheduleDetailTab = "config") => {
      editorGenRef.current += 1;
      validatingSaveRef.current = false;
      setIsValidatingSave(false);
      const draft = taskToEditorDraft(task);
      setEditorDraft(draft);
      setInitialSnapshot(JSON.stringify(draft));
      setEditorNonce((n) => n + 1);
      setDetailTab(tab);
      setFormError(null);
    },
    [],
  );

  const closeEditor = useCallback(() => {
    editorGenRef.current += 1;
    validatingSaveRef.current = false;
    setIsValidatingSave(false);
    setEditorDraft(null);
    setInitialSnapshot("");
    setDetailTab("config");
    setFormError(null);
  }, []);

  const handleSave = useCallback(
    () =>
      executeValidatedScheduleSave({
        editorDraft,
        mutations,
        queryClient,
        validateComposerBeforeSave: params.validateComposerBeforeSave,
        t,
        validatingSaveRef,
        editorGenRef,
        mountedRef,
        setIsValidatingSave,
        setFormError,
        setEditorDraft,
        setInitialSnapshot,
        setEditorNonce,
      }),
    [editorDraft, mutations, params.validateComposerBeforeSave, queryClient, t],
  );

  return {
    editorDraft,
    setEditorDraft,
    editorNonce,
    detailTab,
    setDetailTab,
    formError,
    setFormError,
    isDirty,
    saving:
      isValidatingSave ||
      mutations.createMutation.isPending ||
      mutations.updateMutation.isPending,
    openCreate,
    openEdit,
    closeEditor,
    handleSave,
  };
}

// Projects active create/edit detail state to the top window strip breadcrumb and resets on sidebar re-entry.
function useScheduleBreadcrumbSync(params: {
  editorDraft: ScheduleEditorDraft | null;
  activeTask: ScheduledTask | null;
  resetNonce: number | undefined;
  closeEditor: () => void;
  onBreadcrumbChange?: (
    items: readonly ScheduleBreadcrumbItem[] | null,
  ) => void;
  t: TFunction;
}) {
  const {
    editorDraft,
    activeTask,
    resetNonce,
    closeEditor,
    onBreadcrumbChange,
    t,
  } = params;
  const lastResetNonceRef = useRef(resetNonce);
  const onBreadcrumbRef = useRef(onBreadcrumbChange);
  onBreadcrumbRef.current = onBreadcrumbChange;

  useEffect(() => {
    if (resetNonce !== lastResetNonceRef.current) {
      lastResetNonceRef.current = resetNonce;
      closeEditor();
    }
  }, [closeEditor, resetNonce]);

  const hasDraft = editorDraft !== null;
  const draftId = editorDraft?.id ?? null;
  const draftTitle = editorDraft?.title ?? "";
  const currentLabel = useMemo(() => {
    if (!hasDraft) return null;
    if (!draftId) return t("schedules.breadcrumbNewTask");
    return (
      activeTask?.title || draftTitle.trim() || t("schedules.editTaskTitle")
    );
  }, [activeTask?.title, draftId, draftTitle, hasDraft, t]);

  useEffect(() => {
    if (!onBreadcrumbRef.current) return;
    if (currentLabel === null) {
      onBreadcrumbRef.current(null);
      return;
    }
    onBreadcrumbRef.current([
      {
        label: t("schedules.pageTitle"),
        onSelect: closeEditor,
        testId: "schedules-breadcrumb-root",
      },
      {
        label: currentLabel,
        testId: "schedules-breadcrumb-current",
      },
    ]);
  }, [closeEditor, currentLabel, t]);

  useEffect(
    () => () => {
      onBreadcrumbRef.current?.(null);
    },
    [],
  );
}

// Tracks per-item in-flight toggle intents so concurrent toggles and refetches never disturb sibling switches.
function usePerItemToggleState(
  toggleMutation: ReturnType<
    typeof useScheduledTaskMutations
  >["toggleMutation"],
  t: TFunction,
) {
  const [pendingToggles, setPendingToggles] = useState<Map<string, boolean>>(
    () => new Map(),
  );
  const pendingRef = useRef<Map<string, boolean>>(new Map());
  const mutateAsyncRef = useRef(toggleMutation.mutateAsync);
  mutateAsyncRef.current = toggleMutation.mutateAsync;

  const handleToggle = useCallback(
    (task: ScheduledTask, enabled: boolean) => {
      if (pendingRef.current.has(task.id)) return;
      pendingRef.current.set(task.id, enabled);
      setPendingToggles(new Map(pendingRef.current));
      void (async () => {
        try {
          await mutateAsyncRef.current({ taskId: task.id, enabled });
          appToast.success(
            enabled ? t("schedules.enabledToast") : t("schedules.pausedToast"),
          );
        } catch (error) {
          appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
        } finally {
          pendingRef.current.delete(task.id);
          setPendingToggles(new Map(pendingRef.current));
        }
      })();
    },
    [t],
  );

  const togglingTaskIds = useMemo<ReadonlySet<string>>(
    () =>
      pendingToggles.size === 0
        ? EMPTY_TOGGLING_IDS
        : new Set(pendingToggles.keys()),
    [pendingToggles],
  );

  return { pendingToggles, togglingTaskIds, handleToggle };
}

// Manages row-level manual run, delete confirmation, and close-to-tray actions.
function useScheduleRowActions(
  mutations: ReturnType<typeof useScheduledTaskMutations>,
  editorDraftId: string | null,
  onClearDeletedEditor: () => void,
  t: TFunction,
) {
  const setCloseToTray = useSettingsStore((state) => state.setCloseToTray);
  const [pendingDelete, setPendingDelete] = useState<ScheduledTask | null>(
    null,
  );
  const runNowAsyncRef = useRef(mutations.runNowMutation.mutateAsync);
  runNowAsyncRef.current = mutations.runNowMutation.mutateAsync;
  const editorDraftIdRef = useRef(editorDraftId);
  editorDraftIdRef.current = editorDraftId;

  const handleRunNow = useCallback(
    (task: ScheduledTask) => {
      void (async () => {
        try {
          await runNowAsyncRef.current(task.id);
          appToast.success(t("schedules.runNowStarted", { title: task.title }));
        } catch (error) {
          appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
        }
      })();
    },
    [t],
  );

  const handleConfirmDelete = useCallback(async () => {
    if (!pendingDelete) return;
    const target = pendingDelete;
    try {
      await mutations.deleteMutation.mutateAsync(target.id);
      setPendingDelete(null);
      if (editorDraftIdRef.current === target.id) onClearDeletedEditor();
      appToast.success(t("schedules.deletedToast"));
    } catch (error) {
      appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    }
  }, [mutations.deleteMutation, onClearDeletedEditor, pendingDelete, t]);

  const handleEnableCloseToTray = useCallback(async () => {
    const ok = await setCloseToTray(true);
    if (ok) {
      appToast.success(t("schedules.closeToTrayEnabledToast"));
    }
  }, [setCloseToTray, t]);

  return {
    pendingDelete,
    setPendingDelete,
    deleting: mutations.deleteMutation.isPending,
    runningTaskId: mutations.runNowMutation.isPending
      ? (mutations.runNowMutation.variables ?? null)
      : null,
    handleRunNow,
    handleConfirmDelete,
    handleEnableCloseToTray,
  };
}

// Manages list filtering, editor lifecycle, mutations, and inline validation for `SchedulesView`.
export function useSchedulesController(params: UseSchedulesControllerParams) {
  const { t } = useTranslation();
  const tasksQuery = useScheduledTasksQuery(true);
  const mutations = useScheduledTaskMutations();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const trayAvailable = useSettingsStore(
    (state) => state.hostInfo.trayAvailable,
  );
  const closeToTray = useSettingsStore((state) => state.settings.closeToTray);
  const toggleState = usePerItemToggleState(mutations.toggleMutation, t);

  const rawTasks = tasksQuery.data ?? EMPTY_TASKS;
  const tasks = useMemo(
    () => reconcilePendingToggles(rawTasks, toggleState.pendingToggles),
    [rawTasks, toggleState.pendingToggles],
  );
  const filters = useScheduleListFilters(tasks);
  const editor = useScheduleEditorState(params, mutations, t);
  const rowActions = useScheduleRowActions(
    mutations,
    editor.editorDraft?.id ?? null,
    editor.closeEditor,
    t,
  );

  const activeTask = useMemo(
    () =>
      editor.editorDraft?.id
        ? (tasks.find((item) => item.id === editor.editorDraft?.id) ?? null)
        : null,
    [editor.editorDraft?.id, tasks],
  );
  useScheduleBreadcrumbSync({
    editorDraft: editor.editorDraft,
    activeTask,
    resetNonce: params.resetNonce,
    closeEditor: editor.closeEditor,
    onBreadcrumbChange: params.onBreadcrumbChange,
    t,
  });
  const runsQuery = useScheduledTaskRunsQuery(
    editor.editorDraft?.id && editor.detailTab === "history"
      ? editor.editorDraft.id
      : null,
  );

  return {
    tasks,
    ...filters,
    activeTask,
    loading: tasksQuery.isLoading,
    refreshing: tasksQuery.isFetching,
    refresh: () => void tasksQuery.refetch(),
    runs: runsQuery.data ?? [],
    runsLoading: runsQuery.isLoading,
    showCloseToTrayWarning:
      platform !== "macos" &&
      trayAvailable &&
      filters.enabledCount > 0 &&
      !closeToTray,
    togglingTaskIds: toggleState.togglingTaskIds,
    handleToggle: toggleState.handleToggle,
    ...editor,
    ...rowActions,
  };
}
