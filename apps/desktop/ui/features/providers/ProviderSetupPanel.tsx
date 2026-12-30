/**
 * Agent management workbench container (Settings -> Agent Marketplace -> Configured).
 * Owns Add/Delete dialogs and the unsaved back-navigation guard around `ProviderSetupPanelView`.
 */

import type { ProviderInstanceConfig, ProviderKind } from "@pamu/contracts";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { type TerminalExecutionRootRef, useNavigationStore } from "@/state";
import { AddProviderInstanceDialog } from "./dialogs/AddProviderInstanceDialog";
import { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
import { ProviderSetupPanelView } from "./ProviderSetupPanelView";
import {
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status/useProviderInstances";

export { ProviderSetupPanelView } from "./ProviderSetupPanelView";

export interface ProviderSetupPanelProps {
  addDialogOpen?: boolean;
  onAddDialogOpenChange?: (open: boolean) => void;
  terminalRoot?: TerminalExecutionRootRef | null;
}

// Agent management container owning Add/Delete dialogs and unsaved back-navigation guard.
export function ProviderSetupPanel({
  addDialogOpen: controlledAddOpen,
  onAddDialogOpenChange,
  terminalRoot,
}: ProviderSetupPanelProps) {
  const { t } = useTranslation();
  const editingInstanceId = useNavigationStore(
    (state) => state.editingSettingsInstanceId,
  );
  const setEditingInstanceId = useNavigationStore(
    (state) => state.setEditingSettingsInstanceId,
  );
  const setSelectedId = useNavigationStore(
    (state) => state.setSelectedSettingsInstanceId,
  );
  const fallbackTerminalRoot = useProviderTerminalRoot();
  const effectiveTerminalRoot =
    terminalRoot !== undefined ? terminalRoot : fallbackTerminalRoot;
  const [internalAddOpen, setInternalAddOpen] = useState(false);
  const [addInitialKind, setAddInitialKind] = useState<ProviderKind>("claude");
  const [pendingDelete, setPendingDelete] =
    useState<ProviderInstanceConfig | null>(null);
  const [isDetailDirty, setIsDetailDirty] = useState(false);
  const [confirmDiscardBack, setConfirmDiscardBack] = useState(false);

  const addOpen = controlledAddOpen ?? internalAddOpen;
  const setAddOpen = (next: boolean) => {
    if (!next) setAddInitialKind("claude");
    if (controlledAddOpen === undefined) setInternalAddOpen(next);
    onAddDialogOpenChange?.(next);
  };

  const {
    instances,
    instanceCount,
    atInstanceLimit,
    hostActionsAvailable,
    selectDefaultInstance,
    recheckInstance,
    createInstance,
    updateInstance,
    deleteInstance,
    toggleInstanceEnabled,
    browseExecutable,
    browseDirectory,
    openDocs,
  } = useProviderInstances();

  const editingInstance = editingInstanceId
    ? instances.find((entry) => entry.instance.id === editingInstanceId)
    : undefined;

  const handleConfigure = useCallback(
    (instanceId: string) => {
      setSelectedId(instanceId);
      setEditingInstanceId(instanceId);
    },
    [setEditingInstanceId, setSelectedId],
  );

  const handleBackToList = useCallback(() => {
    if (isDetailDirty) {
      setConfirmDiscardBack(true);
      return;
    }
    setEditingInstanceId(null);
  }, [isDetailDirty, setEditingInstanceId]);

  return (
    <>
      <ProviderSetupPanelView
        instances={instances}
        editingInstance={editingInstance}
        atInstanceLimit={atInstanceLimit}
        hostActionsAvailable={hostActionsAvailable}
        terminalRoot={effectiveTerminalRoot}
        onDirtyChange={setIsDetailDirty}
        onConfigureInstance={handleConfigure}
        onBackToList={handleBackToList}
        onToggleEnabled={(id, checked) =>
          void toggleInstanceEnabled(id, checked)
        }
        onOpenAddDialog={(initialKind = "claude") => {
          setAddInitialKind(initialKind);
          setAddOpen(true);
        }}
        onRecheck={recheckInstance}
        onUpdate={updateInstance}
        onSetDefault={selectDefaultInstance}
        onRequestDelete={setPendingDelete}
        onBrowseExecutable={browseExecutable}
        onBrowseDirectory={browseDirectory}
        onOpenDocs={openDocs}
      />

      <AddProviderInstanceDialog
        open={addOpen}
        initialProviderKind={addInitialKind}
        existingInstanceCount={instanceCount}
        hostActionsAvailable={hostActionsAvailable}
        onBrowseExecutable={browseExecutable}
        onBrowseDirectory={browseDirectory}
        onClose={() => setAddOpen(false)}
        onCreate={async (input) => {
          const created = await createInstance(input);
          if (created) {
            setSelectedId(created.id);
            setEditingInstanceId(created.id);
            return true;
          }
          return false;
        }}
      />

      <DeleteProviderInstanceDialog
        instance={pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={async (instanceId) => {
          const ok = await deleteInstance(instanceId);
          if (ok && editingInstanceId === instanceId) {
            setIsDetailDirty(false);
            setEditingInstanceId(null);
          }
          return ok;
        }}
      />

      <ConfirmDialog
        open={confirmDiscardBack}
        onOpenChange={setConfirmDiscardBack}
        tone="warning"
        contentTestId="provider-discard-changes-dialog"
        title={t("provider.discardChangesTitle")}
        description={t("provider.discardChangesDescription")}
        footer={
          <>
            <Button
              type="button"
              variant="outline"
              size="default"
              onClick={() => setConfirmDiscardBack(false)}
            >
              {t("provider.keepEditingAction")}
            </Button>
            <Button
              type="button"
              variant="default"
              size="default"
              data-testid="provider-discard-changes-confirm"
              onClick={() => {
                setIsDetailDirty(false);
                setConfirmDiscardBack(false);
                setEditingInstanceId(null);
              }}
            >
              {t("provider.discardChangesConfirm")}
            </Button>
          </>
        }
      />
    </>
  );
}
