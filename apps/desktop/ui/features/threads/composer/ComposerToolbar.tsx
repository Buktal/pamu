/**
 * Unified composer bottom toolbar shared by HomeView and ThreadComposerArea.
 * Combines the `+` quick action menu, 1+3 permission mode selector, model & reasoning effort
 * popover, optional trailing slot (Home provider switcher), and Send/Stop primary button under
 * deterministic narrow-window collapse (`useComposerToolbarFit`).
 */

import type {
  PermissionMode,
  ProviderCapabilities,
  ProviderLaunchSpec,
  SkillReference,
} from "@pamu/contracts";
import { cn } from "cn";
import type { ReactNode, RefObject } from "react";
import { ModelPickerPopover } from "@/features/threads/composer-catalog/ModelPickerPopover";
import type { ProviderInstanceSwitchControl } from "@/features/threads/composer-catalog/ModelPickerSections";
import { ComposerActionMenu } from "./ComposerActionMenu";
import { PermissionModeSelector } from "./permission/PermissionModeSelector";
import { useComposerToolbarFit } from "./useComposerToolbarFit";

export interface ComposerToolbarProps {
  providerSettings: ProviderLaunchSpec;
  providerCapabilities?: ProviderCapabilities | null;
  providerLabel: string;
  providerDotClass?: string;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  workspaceAvailable: boolean;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  plusDisabled?: boolean;
  permissionDisabled?: boolean;
  modelDisabled?: boolean;
  shortcutsEnabled?: boolean;
  permissionMenuOpen?: boolean;
  onPermissionMenuOpenChange?: (open: boolean) => void;
  modelPickerOpen?: boolean;
  onModelPickerOpenChange?: (open: boolean) => void;
  plusAnchorRef?: RefObject<HTMLDivElement | null>;
  plusTriggerTestId?: string;
  plusExtraItems?: ReactNode;
  contextControl?: ReactNode;
  trailingExtra?: ReactNode;
  submitControl: ReactNode;
  className?: string;
  onPickAttachments?: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  onInsertSkill?: () => void;
  onSelectSkill?: (skill: SkillReference) => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onOpenProviderSettings?: () => void;
  providerSwitcher?: ProviderInstanceSwitchControl;
}

// Renders the shared composer footer toolbar with deterministic narrow-window priority collapse.
export function ComposerToolbar({
  providerSettings,
  providerCapabilities = null,
  providerLabel,
  providerDotClass,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  workspaceAvailable,
  permissionMode,
  modelId,
  reasoningEffort,
  plusDisabled = false,
  permissionDisabled = false,
  modelDisabled = false,
  shortcutsEnabled = true,
  permissionMenuOpen,
  onPermissionMenuOpenChange,
  modelPickerOpen,
  onModelPickerOpenChange,
  plusAnchorRef,
  plusTriggerTestId,
  plusExtraItems,
  contextControl,
  trailingExtra,
  submitControl,
  className,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
  onInsertSkill,
  onSelectSkill,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onOpenProviderSettings,
  providerSwitcher,
}: ComposerToolbarProps) {
  const toolbarRef = useComposerToolbarFit();
  const hasCustomModels =
    (providerSettings.providerConfig?.customModels.length ?? 0) > 0;
  const modelCatalogUnavailable =
    providerCapabilities !== null &&
    !providerCapabilities.modelCatalog &&
    !hasCustomModels;
  const hasAvailableProviderSwitcher = Boolean(
    providerSwitcher &&
      providerSwitcher.options.length > 0 &&
      !providerSwitcher.disabled,
  );
  const effectiveModelDisabled =
    modelDisabled || (modelCatalogUnavailable && !hasAvailableProviderSwitcher);

  return (
    <div
      ref={toolbarRef}
      data-testid="composer-toolbar"
      className={cn(
        "group/toolbar flex items-end justify-between gap-3",
        className,
      )}
    >
      <div
        className="flex min-w-0 flex-1 items-center"
        data-composer-leading-actions=""
      >
        <div
          className="flex shrink-0 items-center gap-1"
          data-composer-leading-content=""
        >
          <ComposerActionMenu
            disabled={plusDisabled}
            workspaceAvailable={workspaceAvailable}
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            providerInstanceId={providerSettings.instanceId ?? null}
            activeProvider={providerSettings.provider}
            anchorRef={plusAnchorRef}
            triggerTestId={plusTriggerTestId}
            extraItems={plusExtraItems}
            onPickAttachments={onPickAttachments}
            onInsertMention={onInsertMention}
            onInsertSlash={onInsertSlash}
            onInsertSkill={onInsertSkill}
            onSelectSkill={onSelectSkill}
          />
          <PermissionModeSelector
            value={permissionMode}
            open={permissionMenuOpen}
            onOpenChange={onPermissionMenuOpenChange}
            disabled={permissionDisabled}
            shortcutEnabled={shortcutsEnabled}
            onChange={onPermissionModeChange}
          />
        </div>
      </div>

      <div
        className="ml-auto flex shrink-0 items-center justify-end gap-1"
        data-composer-trailing-actions=""
      >
        {contextControl}
        <ModelPickerPopover
          providerSettings={providerSettings}
          providerLabel={providerLabel}
          providerDotClass={providerDotClass}
          workspacePath={workspacePath}
          modelId={modelId}
          reasoningEffort={reasoningEffort}
          open={modelPickerOpen}
          onOpenChange={onModelPickerOpenChange}
          disabled={effectiveModelDisabled}
          modelCatalogDisabled={modelCatalogUnavailable}
          shortcutEnabled={shortcutsEnabled}
          onChange={onExecutionSettingsChange}
          onOpenProviderSettings={onOpenProviderSettings}
          providerSwitcher={providerSwitcher}
        />
        {trailingExtra}
        {submitControl}
      </div>
    </div>
  );
}
