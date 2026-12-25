/**
 * Multi-instance agent management workbench (Settings -> Agent Marketplace -> My agents).
 * Pairs a grouped left instance rail (built-ins + extra accounts, custom ACP agents) with the keyed
 * ProviderDetailSection, the Add dialog (enforcing the 64-instance cap), and Delete confirmation.
 */

import type {
  ProviderInstanceConfig,
  ProviderKind,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { cn } from "cn";
import { Plus } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { AppSpinner } from "@/components/Spinner";
import { type TerminalExecutionRootRef, useNavigationStore } from "@/state";
import { AddProviderInstanceDialog } from "./dialogs/AddProviderInstanceDialog";
import { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
import { ProviderDetailSection } from "./ProviderDetailSection";
import { resolveAccentDotClass } from "./providerDescriptorUi";
import { readinessBadgeSpec } from "./status/providerReadiness";
import {
  type ProviderInstanceState,
  useProviderInstances,
  useProviderTerminalRoot,
} from "./status/useProviderInstances";

export interface ProviderSetupPanelProps {
  addDialogOpen?: boolean;
  onAddDialogOpenChange?: (open: boolean) => void;
  terminalRoot?: TerminalExecutionRootRef | null;
}

export interface ProviderSetupPanelViewProps {
  grouped: {
    builtin: readonly ProviderInstanceState[];
    acp: readonly ProviderInstanceState[];
  };
  active: ProviderInstanceState | undefined;
  atInstanceLimit: boolean;
  hostActionsAvailable: boolean;
  terminalRoot?: TerminalExecutionRootRef | null;
  onDirtyChange?: (dirty: boolean) => void;
  onSelectInstance: (instanceId: string) => void;
  onToggleEnabled: (instanceId: string, enabled: boolean) => void;
  onOpenAddDialog: (initialKind?: ProviderKind) => void;
  onRecheck: (instanceId: string) => Promise<void>;
  onUpdate: (
    input: UpdateProviderInstanceInput,
  ) => Promise<ProviderInstanceConfig | null>;
  onSetDefault: (instanceId: string) => Promise<void>;
  onRequestDelete: (instance: ProviderInstanceConfig) => void;
  onBrowseExecutable: () => Promise<string | null>;
  onBrowseDirectory: () => Promise<string | null>;
  onOpenDocs: (providerId: string) => Promise<void>;
}

// Pure master-detail workbench view (exported separately for deterministic SSR tests).
export function ProviderSetupPanelView({
  grouped,
  active,
  atInstanceLimit,
  hostActionsAvailable,
  terminalRoot = null,
  onDirtyChange,
  onSelectInstance,
  onToggleEnabled,
  onOpenAddDialog,
  onRecheck,
  onUpdate,
  onSetDefault,
  onRequestDelete,
  onBrowseExecutable,
  onBrowseDirectory,
  onOpenDocs,
}: ProviderSetupPanelViewProps) {
  const { t } = useTranslation();

  return (
    <div className="@container w-full">
      <div
        data-testid="provider-setup-panel"
        className="flex w-full flex-col overflow-x-clip rounded-xl border border-border bg-card @2xl:flex-row"
      >
        {/* Instance selector rail (top strip on narrow panes, left column on wide panes) */}
        <div className="flex w-full shrink-0 flex-col gap-3 border-b border-border-subtle bg-surface/40 p-3 @2xl:w-56 @2xl:gap-4 @2xl:border-r @2xl:border-b-0">
          {/* Group 1: Built-in 5 + multi-account clones */}
          <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-xs font-medium text-subtle-foreground">
                {t("provider.groupBuiltin")}
              </span>
              <span className="font-mono text-xs tabular-nums text-subtle-foreground">
                {grouped.builtin.length}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1 @md:grid-cols-3 @2xl:flex @2xl:flex-col">
              {grouped.builtin.map((entry) => (
                <ProviderInstanceRailRow
                  key={entry.instance.id}
                  entry={entry}
                  selected={active?.instance.id === entry.instance.id}
                  onSelect={() => onSelectInstance(entry.instance.id)}
                />
              ))}
            </div>
          </div>

          {/* Group 2: Custom Generic ACP instances */}
          <div className="flex flex-col gap-1 border-t border-border-subtle pt-3">
            <div className="flex items-center justify-between px-2 py-1">
              <span className="text-xs font-medium text-subtle-foreground">
                {t("provider.groupCustomAcp")}
              </span>
              <span className="font-mono text-xs tabular-nums text-subtle-foreground">
                {grouped.acp.length}
              </span>
            </div>
            {grouped.acp.length === 0 ? (
              <div className="flex items-center justify-between gap-2 px-2 py-1">
                <span className="text-sm text-muted-foreground">
                  {t("provider.groupCustomAcpEmpty")}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="provider-rail-add-acp-button"
                  disabled={atInstanceLimit}
                  onClick={() => onOpenAddDialog("acp")}
                >
                  <Plus data-icon="inline-start" />
                  {t("provider.addAcpCta")}
                </Button>
              </div>
            ) : (
              <div className="grid grid-cols-2 gap-1 @md:grid-cols-3 @2xl:flex @2xl:flex-col">
                {grouped.acp.map((entry) => (
                  <ProviderInstanceRailRow
                    key={entry.instance.id}
                    entry={entry}
                    selected={active?.instance.id === entry.instance.id}
                    onSelect={() => onSelectInstance(entry.instance.id)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Selected Instance Detail */}
        {active && (
          <ProviderDetailSection
            key={active.instance.id}
            active={active}
            hostActionsAvailable={hostActionsAvailable}
            terminalRoot={terminalRoot}
            onDirtyChange={onDirtyChange}
            onRecheck={onRecheck}
            onUpdate={onUpdate}
            onToggleEnabled={async (id, enabled) =>
              onToggleEnabled(id, enabled)
            }
            onSetDefault={onSetDefault}
            onRequestDelete={onRequestDelete}
            onBrowseExecutable={onBrowseExecutable}
            onBrowseDirectory={onBrowseDirectory}
            onOpenDocs={onOpenDocs}
          />
        )}
      </div>
    </div>
  );
}

// Single selectable instance row inside the provider rail.
function ProviderInstanceRailRow({
  entry,
  selected,
  onSelect,
}: {
  entry: ProviderInstanceState;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const badge = readinessBadgeSpec(entry.readiness.kind);

  return (
    <div
      data-testid={`provider-instance-row-${entry.instance.id}`}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "group flex min-w-0 items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors",
        selected
          ? "border-border-hover bg-selected"
          : "border-transparent hover:bg-surface-hover",
      )}
    >
      <Pressable
        type="button"
        onClick={onSelect}
        aria-pressed={selected}
        className="flex min-w-0 flex-1 items-center gap-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <span
          className={cn(
            "h-4 w-1 shrink-0 rounded-full",
            resolveAccentDotClass(
              entry.instance.accentColor,
              entry.instance.providerKind,
            ),
          )}
        />
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-1.5">
            <span
              className={cn(
                "truncate text-sm font-medium",
                entry.instance.enabled
                  ? "text-foreground"
                  : "text-subtle-foreground",
              )}
            >
              {entry.instance.displayName}
            </span>
            {entry.isDefault && (
              <span className="shrink-0 rounded-sm bg-surface px-1 py-0.5 text-xs text-muted-foreground">
                {t("provider.defaultBadge")}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {entry.instance.enabled ? (
              entry.isProbing ? (
                <AppSpinner className="size-2.5 shrink-0" />
              ) : (
                <span
                  className={cn(
                    "size-1.5 shrink-0 rounded-full",
                    badge.dotClass,
                  )}
                />
              )
            ) : (
              <span className="size-1.5 shrink-0 rounded-full bg-subtle-foreground" />
            )}
            <span className="truncate">
              {entry.instance.enabled
                ? t(badge.labelKey)
                : t("provider.statusDisabled")}
            </span>
          </div>
        </div>
      </Pressable>
    </div>
  );
}

// Master-detail Settings -> Providers workbench with dirty-edit switch guard.
export function ProviderSetupPanel({
  addDialogOpen: controlledAddOpen,
  onAddDialogOpenChange,
  terminalRoot,
}: ProviderSetupPanelProps) {
  const { t } = useTranslation();
  const selectedId = useNavigationStore(
    (state) => state.selectedSettingsInstanceId,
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
  const [pendingSelectId, setPendingSelectId] = useState<string | null>(null);

  const addOpen = controlledAddOpen ?? internalAddOpen;
  const setAddOpen = (next: boolean) => {
    if (!next) setAddInitialKind("claude");
    if (controlledAddOpen === undefined) setInternalAddOpen(next);
    onAddDialogOpenChange?.(next);
  };

  const {
    instances,
    grouped,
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

  const active =
    instances.find((entry) => entry.instance.id === selectedId) ?? instances[0];

  const handleSelectInstance = useCallback(
    (nextId: string) => {
      if (nextId === active?.instance.id) return;
      if (isDetailDirty) {
        setPendingSelectId(nextId);
        return;
      }
      setSelectedId(nextId);
    },
    [active?.instance.id, isDetailDirty, setSelectedId],
  );

  return (
    <>
      <ProviderSetupPanelView
        grouped={grouped}
        active={active}
        atInstanceLimit={atInstanceLimit}
        hostActionsAvailable={hostActionsAvailable}
        terminalRoot={effectiveTerminalRoot}
        onDirtyChange={setIsDetailDirty}
        onSelectInstance={handleSelectInstance}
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
        onClose={() => setAddOpen(false)}
        onCreate={async (input) => {
          const created = await createInstance(input);
          if (created) {
            setSelectedId(created.id);
            return true;
          }
          return false;
        }}
      />

      <DeleteProviderInstanceDialog
        instance={pendingDelete}
        onClose={() => setPendingDelete(null)}
        onConfirm={deleteInstance}
      />

      <ConfirmDialog
        open={pendingSelectId !== null}
        onOpenChange={(open) => {
          if (!open) setPendingSelectId(null);
        }}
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
              onClick={() => setPendingSelectId(null)}
            >
              {t("provider.keepEditingAction")}
            </Button>
            <Button
              type="button"
              variant="default"
              size="default"
              data-testid="provider-discard-changes-confirm"
              onClick={() => {
                if (pendingSelectId) {
                  setIsDetailDirty(false);
                  setSelectedId(pendingSelectId);
                }
                setPendingSelectId(null);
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
