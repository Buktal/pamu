/**
 * Card 2 (Execution policy) for Settings -> Agents -> Local MCP Service:
 * flat rows for default execution agent, external model override toggle, 4-tier PermissionMode
 * ceiling selector, managed worktree default toggle, and internal agent collaboration toggle.
 */
import type {
  LocalMcpSettings,
  LocalMcpSettingsPatch,
  PermissionMode,
  ProviderInstanceConfig,
} from "@pamu/contracts";
import { useTranslation } from "react-i18next";
import { AppSelect } from "@/components/FormField";
import {
  matchesSettingsRowSearch,
  SettingsCard,
  SettingsRow,
} from "@/components/SettingsLayout";
import { ToggleSwitch } from "@/components/ToggleSwitch";

const FOLLOW_DEFAULT_AGENT_VALUE = "__pamu_default__";

const ORDERED_PERMISSION_MODES: readonly PermissionMode[] = [
  "read_only",
  "ask",
  "auto_edit",
  "full_access",
];

export interface LocalMcpPolicyCardProps {
  settings: LocalMcpSettings;
  providerInstances: readonly ProviderInstanceConfig[];
  settingsSearch: string;
  busy: boolean;
  onPatchSettings: (patch: LocalMcpSettingsPatch) => Promise<void>;
}

// Renders Card 2 (Execution policy) with flat policy rows and an AppSelect for 4-tier PermissionMode.
export function LocalMcpPolicyCard({
  settings,
  providerInstances,
  settingsSearch,
  busy,
  onPatchSettings,
}: LocalMcpPolicyCardProps) {
  const { t } = useTranslation();
  const enabledInstances = providerInstances.filter((item) => item.enabled);
  const selectedAgentValue =
    settings.defaultProviderInstanceId &&
    enabledInstances.some(
      (item) => item.id === settings.defaultProviderInstanceId,
    )
      ? settings.defaultProviderInstanceId
      : FOLLOW_DEFAULT_AGENT_VALUE;

  const agentOptions = [
    {
      value: FOLLOW_DEFAULT_AGENT_VALUE,
      label: t("localMcp.defaultAgentFollowPamu"),
    },
    ...enabledInstances.map((instance) => ({
      value: instance.id,
      label: instance.displayName,
    })),
  ];

  const permissionOptions = ORDERED_PERMISSION_MODES.map((mode) => ({
    value: mode,
    label: t(`localMcp.permissionModes.${mode}`),
  }));

  return (
    <SettingsCard
      testId="local-mcp-policy-card"
      title={t("localMcp.cardPolicyTitle")}
    >
      <SettingsRow
        testId="local-mcp-default-agent-row"
        label={t("localMcp.defaultAgentLabel")}
        description={t("localMcp.defaultAgentDescription")}
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.defaultAgentLabel"),
          "agent",
          "default",
          "智能体",
        ])}
        control={
          <AppSelect
            value={selectedAgentValue}
            disabled={busy}
            onValueChange={(next) =>
              void onPatchSettings({
                defaultProviderInstanceId:
                  next === FOLLOW_DEFAULT_AGENT_VALUE ? null : next,
              })
            }
            options={agentOptions}
            ariaLabel={t("localMcp.defaultAgentLabel")}
            testId="local-mcp-default-agent-select"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-model-override-row"
        label={t("localMcp.allowModelOverrideLabel")}
        description={t("localMcp.allowModelOverrideDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.allowModelOverrideLabel"),
          "model",
          "override",
          "模型",
        ])}
        control={
          <ToggleSwitch
            checked={settings.allowModelOverride}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onPatchSettings({ allowModelOverride: checked })
            }
            ariaLabel={t("localMcp.allowModelOverrideLabel")}
            testId="local-mcp-model-override-toggle"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-max-permission-row"
        label={t("localMcp.maxPermissionLabel")}
        description={t("localMcp.maxPermissionDescription")}
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.maxPermissionLabel"),
          "permission",
          "权限",
        ])}
        control={
          <AppSelect
            value={settings.maxPermissionMode}
            disabled={busy}
            onValueChange={(next) =>
              void onPatchSettings({ maxPermissionMode: next })
            }
            options={permissionOptions}
            ariaLabel={t("localMcp.maxPermissionLabel")}
            testId="local-mcp-max-permission-select"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-default-worktree-row"
        label={t("localMcp.defaultWorktreeLabel")}
        description={t("localMcp.defaultWorktreeDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.defaultWorktreeLabel"),
          "worktree",
          "工作副本",
        ])}
        control={
          <ToggleSwitch
            checked={settings.defaultUseWorktree}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onPatchSettings({ defaultUseWorktree: checked })
            }
            ariaLabel={t("localMcp.defaultWorktreeLabel")}
            testId="local-mcp-default-worktree-toggle"
          />
        }
      />

      <SettingsRow
        testId="local-mcp-internal-bridge-row"
        label={t("localMcp.internalBridgeLabel")}
        description={t("localMcp.internalBridgeDescription")}
        controlWidth="auto"
        highlighted={matchesSettingsRowSearch(settingsSearch, [
          t("localMcp.internalBridgeLabel"),
          "internal",
          "bridge",
          "delegate",
          "workbench",
          "协同",
          "委派",
          "工作台",
        ])}
        control={
          <ToggleSwitch
            checked={settings.internalAgentBridgeEnabled}
            disabled={busy}
            onCheckedChange={(checked) =>
              void onPatchSettings({ internalAgentBridgeEnabled: checked })
            }
            ariaLabel={t("localMcp.internalBridgeLabel")}
            testId="local-mcp-internal-bridge-toggle"
          />
        }
      />
    </SettingsCard>
  );
}
