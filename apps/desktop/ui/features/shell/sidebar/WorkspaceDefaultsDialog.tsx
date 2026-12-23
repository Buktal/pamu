/**
 * Modal dialog allowing users to configure or clear per-workspace default Provider instance,
 * default model, and default permission mode via `agent_update_workspace_defaults`.
 * Reuses `useProviderInstances`, `ModelPickerPopover`, and `PermissionModeSelector`.
 */

import type { PermissionMode, Workspace } from "@pamu/contracts";
import { useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, RotateCcw, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FormField, FormFieldLabel } from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogTitle,
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { Dialog } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type ProviderInstanceState,
  useProviderInstances,
} from "@/features/providers";
import {
  ModelPickerPopover,
  PermissionModeSelector,
} from "@/features/threads/composer";
import { buildInstanceProviderSettings } from "@/lib/providerDescriptors";
import {
  createClearedWorkspaceDefaultsDraft,
  createWorkspaceDefaultsDraft,
  saveWorkspaceDefaults,
  type WorkspaceDefaultsDraft,
} from "./workspaceDefaultsModel";

export interface WorkspaceDefaultsDialogBodyProps {
  workspace: Workspace;
  instances: readonly ProviderInstanceState[];
  draft: WorkspaceDefaultsDraft;
  saving?: boolean;
  onDraftChange: (next: WorkspaceDefaultsDraft) => void;
  onSave: () => void;
  onCancel: () => void;
}

// Pure presentational dialog body for configuring a workspace's default Provider, model, and permission mode.
export function WorkspaceDefaultsDialogBody({
  workspace,
  instances,
  draft,
  saving = false,
  onDraftChange,
  onSave,
  onCancel,
}: WorkspaceDefaultsDialogBodyProps) {
  const { t } = useTranslation();
  const enabledInstances = useMemo(
    () => instances.filter((entry) => entry.instance.enabled),
    [instances],
  );
  const selectedInstance = useMemo(
    () =>
      draft.defaultInstanceId
        ? (instances.find(
            (entry) => entry.instance.id === draft.defaultInstanceId,
          ) ?? null)
        : null,
    [draft.defaultInstanceId, instances],
  );
  const effectiveModelInstance =
    selectedInstance ?? enabledInstances[0] ?? null;
  const providerLaunchSpec = useMemo(
    () =>
      effectiveModelInstance
        ? buildInstanceProviderSettings(effectiveModelInstance.instance)
        : null,
    [effectiveModelInstance],
  );
  const hasAnyOverride =
    draft.defaultInstanceId !== null ||
    draft.defaultModelId !== null ||
    draft.defaultPermissionMode !== null;

  return (
    <div
      data-testid="workspace-defaults-dialog-body"
      className="flex flex-col gap-4"
    >
      <div className="flex flex-col gap-1">
        <AppDialogTitle>{t("sidebar.workspaceDefaultsTitle")}</AppDialogTitle>
        <AppDialogDescription>
          {t("sidebar.workspaceDefaultsDescription", { name: workspace.name })}
        </AppDialogDescription>
      </div>

      <FormField>
        <FormFieldLabel>
          {t("sidebar.workspaceDefaultsInstanceLabel")}
        </FormFieldLabel>
        <div className="flex items-center gap-2">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  data-testid="workspace-defaults-instance-trigger"
                  className="flex-1 justify-between font-normal"
                />
              }
            >
              <span className="truncate">
                {selectedInstance
                  ? selectedInstance.instance.displayName
                  : t("sidebar.workspaceDefaultsFollowGlobal")}
              </span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="start">
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  data-testid="workspace-defaults-instance-global"
                  onClick={() =>
                    onDraftChange({
                      ...draft,
                      defaultInstanceId: null,
                      defaultModelId: null,
                    })
                  }
                >
                  <span className="flex-1">
                    {t("sidebar.workspaceDefaultsFollowGlobal")}
                  </span>
                  {draft.defaultInstanceId === null && (
                    <Check className="size-3.5 text-foreground" />
                  )}
                </AppDropdownMenuItem>
                {enabledInstances.length > 0 && <DropdownMenuSeparator />}
                {enabledInstances.map((entry) => (
                  <AppDropdownMenuItem
                    key={entry.instance.id}
                    data-testid={`workspace-defaults-instance-${entry.instance.id}`}
                    onClick={() =>
                      onDraftChange({
                        ...draft,
                        defaultInstanceId: entry.instance.id,
                        defaultModelId:
                          entry.instance.id === draft.defaultInstanceId
                            ? draft.defaultModelId
                            : null,
                      })
                    }
                  >
                    <span className="flex-1 truncate">
                      {entry.instance.displayName}
                    </span>
                    {draft.defaultInstanceId === entry.instance.id && (
                      <Check className="size-3.5 text-foreground" />
                    )}
                  </AppDropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </AppDropdownMenuContent>
          </DropdownMenu>
        </div>
      </FormField>

      <FormField>
        <FormFieldLabel>
          {t("sidebar.workspaceDefaultsModelLabel")}
        </FormFieldLabel>
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5">
          {providerLaunchSpec && effectiveModelInstance ? (
            <ModelPickerPopover
              providerSettings={providerLaunchSpec}
              providerLabel={effectiveModelInstance.instance.displayName}
              workspacePath={workspace.path}
              modelId={draft.defaultModelId}
              reasoningEffort={null}
              disabled={saving}
              shortcutEnabled={false}
              onChange={(next) =>
                onDraftChange({ ...draft, defaultModelId: next.modelId })
              }
            />
          ) : (
            <span className="text-sm text-muted-foreground">
              {t("sidebar.workspaceDefaultsFollowGlobal")}
            </span>
          )}
          {draft.defaultModelId !== null && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={saving}
              data-testid="workspace-defaults-clear-model"
              onClick={() => onDraftChange({ ...draft, defaultModelId: null })}
            >
              <X className="size-3" />
              <span>{t("sidebar.workspaceDefaultsClear")}</span>
            </Button>
          )}
        </div>
      </FormField>

      <FormField>
        <FormFieldLabel>
          {t("sidebar.workspaceDefaultsPermissionLabel")}
        </FormFieldLabel>
        <div className="flex items-center justify-between gap-2 rounded-lg border border-border-subtle bg-surface px-2.5 py-1.5">
          {draft.defaultPermissionMode !== null ? (
            <PermissionModeSelector
              value={draft.defaultPermissionMode}
              disabled={saving}
              shortcutEnabled={false}
              onChange={(nextMode: PermissionMode) =>
                onDraftChange({ ...draft, defaultPermissionMode: nextMode })
              }
            />
          ) : (
            <div className="flex items-center gap-2">
              <span className="text-sm text-muted-foreground">
                {t("sidebar.workspaceDefaultsFollowGlobal")}
              </span>
              <PermissionModeSelector
                value="ask"
                disabled={saving}
                shortcutEnabled={false}
                onChange={(nextMode: PermissionMode) =>
                  onDraftChange({ ...draft, defaultPermissionMode: nextMode })
                }
              />
            </div>
          )}
          {draft.defaultPermissionMode !== null && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={saving}
              data-testid="workspace-defaults-clear-permission"
              onClick={() =>
                onDraftChange({ ...draft, defaultPermissionMode: null })
              }
            >
              <X className="size-3" />
              <span>{t("sidebar.workspaceDefaultsClear")}</span>
            </Button>
          )}
        </div>
      </FormField>

      <div className="flex items-center justify-between gap-2 pt-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={saving || !hasAnyOverride}
          data-testid="workspace-defaults-reset-all"
          onClick={() => onDraftChange(createClearedWorkspaceDefaultsDraft())}
        >
          <RotateCcw className="size-3.5" />
          <span>{t("sidebar.workspaceDefaultsResetAll")}</span>
        </Button>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={saving}
            onClick={onCancel}
          >
            {t("sidebar.workspaceDefaultsCancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={saving}
            data-testid="workspace-defaults-save"
            onClick={onSave}
          >
            {t("sidebar.workspaceDefaultsSave")}
          </Button>
        </div>
      </div>
    </div>
  );
}

export interface WorkspaceDefaultsDialogProps {
  workspace: Workspace | null;
  onClose: () => void;
}

// Stateful modal container binding `WorkspaceDefaultsDialogBody` to live provider instances and React Query.
export function WorkspaceDefaultsDialog({
  workspace,
  onClose,
}: WorkspaceDefaultsDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { instances } = useProviderInstances();
  const [draft, setDraft] = useState<WorkspaceDefaultsDraft>(() =>
    workspace
      ? createWorkspaceDefaultsDraft(workspace)
      : createClearedWorkspaceDefaultsDraft(),
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!workspace) return;
    setDraft(createWorkspaceDefaultsDraft(workspace));
  }, [workspace]);

  const handleSave = async () => {
    if (!workspace || saving) return;
    setSaving(true);
    try {
      const updated = await saveWorkspaceDefaults({
        workspaceId: workspace.id,
        draft,
        queryClient,
        savedToastMessage: t("sidebar.workspaceDefaultsSaved"),
      });
      if (updated) {
        onClose();
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open={workspace !== null}
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <AppDialogContent
        data-testid="workspace-defaults-dialog"
        className="max-w-md"
      >
        {workspace && (
          <WorkspaceDefaultsDialogBody
            workspace={workspace}
            instances={instances}
            draft={draft}
            saving={saving}
            onDraftChange={setDraft}
            onSave={() => void handleSave()}
            onCancel={onClose}
          />
        )}
      </AppDialogContent>
    </Dialog>
  );
}
