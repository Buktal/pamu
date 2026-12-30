/**
 * Pure list-to-detail view for Settings -> Agent Management,
 * exported separately for deterministic SSR testing.
 */

import type {
  ProviderInstanceConfig,
  ProviderKind,
  UpdateProviderInstanceInput,
} from "@pamu/contracts";
import { ArrowLeft } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import type { TerminalExecutionRootRef } from "@/state";
import { ProviderDetailSection } from "./ProviderDetailSection";
import { ProviderListCard } from "./ProviderListCard";
import type { ProviderInstanceState } from "./status/useProviderInstances";

interface ProviderSetupPanelViewProps {
  instances: readonly ProviderInstanceState[];
  editingInstance: ProviderInstanceState | undefined;
  atInstanceLimit: boolean;
  hostActionsAvailable: boolean;
  terminalRoot?: TerminalExecutionRootRef | null;
  onDirtyChange?: (dirty: boolean) => void;
  onConfigureInstance: (instanceId: string) => void;
  onBackToList: () => void;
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

// Switches cleanly between the unified flat list card and the full-width 832px detail view.
export function ProviderSetupPanelView({
  instances,
  editingInstance,
  atInstanceLimit,
  hostActionsAvailable,
  terminalRoot = null,
  onDirtyChange,
  onConfigureInstance,
  onBackToList,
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

  if (editingInstance) {
    return (
      <div
        data-testid="provider-setup-panel"
        className="flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <ProviderDetailSection
          key={editingInstance.instance.id}
          active={editingInstance}
          backAction={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="provider-detail-back-button"
              onClick={onBackToList}
              className="w-fit text-muted-foreground hover:text-foreground"
            >
              <ArrowLeft data-icon="inline-start" />
              {t("provider.backToAgentsList")}
            </Button>
          }
          hostActionsAvailable={hostActionsAvailable}
          terminalRoot={terminalRoot}
          onDirtyChange={onDirtyChange}
          onRecheck={onRecheck}
          onUpdate={onUpdate}
          onToggleEnabled={async (id, enabled) => onToggleEnabled(id, enabled)}
          onSetDefault={onSetDefault}
          onRequestDelete={onRequestDelete}
          onBrowseExecutable={onBrowseExecutable}
          onBrowseDirectory={onBrowseDirectory}
          onOpenDocs={onOpenDocs}
        />
      </div>
    );
  }

  return (
    <div data-testid="provider-setup-panel" className="w-full">
      <ProviderListCard
        instances={instances}
        atInstanceLimit={atInstanceLimit}
        onConfigureInstance={onConfigureInstance}
        onToggleEnabled={onToggleEnabled}
        onOpenAddDialog={() => onOpenAddDialog("claude")}
      />
    </div>
  );
}
