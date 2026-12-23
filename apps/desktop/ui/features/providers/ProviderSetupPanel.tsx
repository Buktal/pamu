/**
 * Multi-instance Provider management workbench for Settings -> Providers.
 * Pairs a grouped left instance rail (5 built-ins + clones, Custom ACP) with the keyed ProviderDetailSection,
 * Add Provider Instance dialog (enforcing the 64-instance cap), and Delete confirmation modal.
 */

import type {
  ProviderInstanceConfig,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { cn } from "cn";
import { Plus } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Spinner } from "@/components/ui/spinner";
import { type TerminalExecutionRootRef, useNavigationStore } from "@/state";
import { AddProviderInstanceDialog } from "./dialogs/AddProviderInstanceDialog";
import { DeleteProviderInstanceDialog } from "./dialogs/DeleteProviderInstanceDialog";
import { ProviderDetailSection } from "./ProviderDetailSection";
import {
  MAX_PROVIDER_INSTANCES,
  resolveAccentDotClass,
} from "./providerDescriptorUi";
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
  instanceCount: number;
  atInstanceLimit: boolean;
  hostActionsAvailable: boolean;
  terminalRoot?: TerminalExecutionRootRef | null;
  onSelectInstance: (instanceId: string) => void;
  onToggleEnabled: (instanceId: string, enabled: boolean) => void;
  onOpenAddDialog: () => void;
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
  instanceCount,
  atInstanceLimit,
  hostActionsAvailable,
  terminalRoot = null,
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
    <div
      data-testid="provider-setup-panel"
      className="flex w-full flex-col overflow-hidden rounded-xl border border-border bg-card md:flex-row"
    >
      {/* Left Instance Rail */}
      <div className="flex w-full shrink-0 flex-col gap-4 border-b border-border-subtle bg-surface/40 p-3 md:w-56 md:border-r md:border-b-0">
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
          {grouped.builtin.map((entry) => (
            <ProviderInstanceRailRow
              key={entry.instance.id}
              entry={entry}
              selected={active?.instance.id === entry.instance.id}
              onSelect={() => onSelectInstance(entry.instance.id)}
              onToggleEnabled={(checked) =>
                onToggleEnabled(entry.instance.id, checked)
              }
            />
          ))}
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
            <div className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-card px-3 py-2.5">
              <p className="text-xs text-muted-foreground">
                {t("provider.groupCustomAcpEmpty")}
              </p>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={atInstanceLimit}
                onClick={onOpenAddDialog}
                className="w-fit"
              >
                <Plus data-icon="inline-start" />
                {t("provider.addAcpCta")}
              </Button>
            </div>
          ) : (
            grouped.acp.map((entry) => (
              <ProviderInstanceRailRow
                key={entry.instance.id}
                entry={entry}
                selected={active?.instance.id === entry.instance.id}
                onSelect={() => onSelectInstance(entry.instance.id)}
                onToggleEnabled={(checked) =>
                  onToggleEnabled(entry.instance.id, checked)
                }
              />
            ))
          )}
        </div>

        {/* Instance counter footer */}
        <div className="mt-auto flex items-center justify-between border-t border-border-subtle px-2 pt-2.5 text-xs text-subtle-foreground">
          <span>{t("provider.instanceQuotaLabel")}</span>
          <span className="font-mono tabular-nums">
            {instanceCount} / {MAX_PROVIDER_INSTANCES}
          </span>
        </div>
      </div>

      {/* Right Selected Instance Detail */}
      {active && (
        <ProviderDetailSection
          key={active.instance.id}
          active={active}
          hostActionsAvailable={hostActionsAvailable}
          terminalRoot={terminalRoot}
          onRecheck={onRecheck}
          onUpdate={onUpdate}
          onToggleEnabled={async (id, enabled) => onToggleEnabled(id, enabled)}
          onSetDefault={onSetDefault}
          onRequestDelete={onRequestDelete}
          onBrowseExecutable={onBrowseExecutable}
          onBrowseDirectory={onBrowseDirectory}
          onOpenDocs={onOpenDocs}
        />
      )}
    </div>
  );
}

// Single selectable instance row inside the left provider rail.
function ProviderInstanceRailRow({
  entry,
  selected,
  onSelect,
  onToggleEnabled,
}: {
  entry: ProviderInstanceState;
  selected: boolean;
  onSelect: () => void;
  onToggleEnabled: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const badge = readinessBadgeSpec(entry.readiness.kind);

  return (
    <div
      data-testid={`provider-instance-row-${entry.instance.id}`}
      data-selected={selected ? "true" : "false"}
      className={cn(
        "group flex items-center justify-between gap-2 rounded-lg border px-2.5 py-2 transition-colors",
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
            "size-2 shrink-0 rounded-full",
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
                <Spinner className="size-2.5 shrink-0" />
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

      <ToggleSwitch
        checked={entry.instance.enabled}
        ariaLabel={t("provider.toggleInstanceEnabled", {
          name: entry.instance.displayName,
        })}
        testId={`instance-toggle-${entry.instance.id}`}
        onCheckedChange={onToggleEnabled}
      />
    </div>
  );
}

// Master-detail Settings -> Providers workbench with multi-instance controls.
export function ProviderSetupPanel({
  addDialogOpen: controlledAddOpen,
  onAddDialogOpenChange,
  terminalRoot,
}: ProviderSetupPanelProps) {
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
  const [pendingDelete, setPendingDelete] =
    useState<ProviderInstanceConfig | null>(null);

  const addOpen = controlledAddOpen ?? internalAddOpen;
  const setAddOpen = (next: boolean) => {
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

  return (
    <>
      <ProviderSetupPanelView
        grouped={grouped}
        active={active}
        instanceCount={instanceCount}
        atInstanceLimit={atInstanceLimit}
        hostActionsAvailable={hostActionsAvailable}
        terminalRoot={effectiveTerminalRoot}
        onSelectInstance={setSelectedId}
        onToggleEnabled={(id, checked) =>
          void toggleInstanceEnabled(id, checked)
        }
        onOpenAddDialog={() => setAddOpen(true)}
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
    </>
  );
}
