/**
 * Settings -> Agents -> Local MCP Service page: bare H1 header and two flat SettingsCards
 * (Service & access, Execution policy) with zero collapsibles and zero healthy-state diagnostics.
 */
import { AlertCircle } from "lucide-react";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { useNavigationStore, useSettingsStore } from "@/state";
import { LocalMcpPolicyCard } from "./LocalMcpPolicyCard";
import { LocalMcpServiceCard } from "./LocalMcpServiceCard";
import { useLocalMcpSettings } from "./useLocalMcpSettings";

// Renders the Local MCP Service settings section obeying DESIGN.md flat-configuration rules.
export function LocalMcpSettingsSection() {
  const { t } = useTranslation();
  const settingsSearch = useNavigationStore((state) => state.settingsSearch);
  const providerInstancesMap = useSettingsStore(
    (state) => state.settings.providerInstances,
  );
  const providerInstances = useMemo(
    () => Object.values(providerInstancesMap),
    [providerInstancesMap],
  );
  const controller = useLocalMcpSettings();

  return (
    <>
      <SettingsPageHeader title={t("localMcp.title")} />

      <div
        data-testid="local-mcp-settings-section"
        className="flex flex-col gap-4"
      >
        {controller.loadError && (
          <StatusAlert
            tone="destructive"
            density="compact"
            icon={<AlertCircle />}
            description={controller.loadError}
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={controller.retryLoad}
              >
                {t("localMcp.retryAction")}
              </Button>
            }
          />
        )}

        <LocalMcpServiceCard
          controller={controller}
          settingsSearch={settingsSearch}
        />

        <LocalMcpPolicyCard
          settings={controller.state.settings}
          providerInstances={providerInstances}
          settingsSearch={settingsSearch}
          busy={controller.busy}
          onPatchSettings={controller.onPatchSettings}
        />
      </div>
    </>
  );
}
