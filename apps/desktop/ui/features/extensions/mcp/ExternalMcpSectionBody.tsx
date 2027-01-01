/**
 * Presentational view body for Settings -> Extensions -> External MCP.
 * Renders a bare page heading, AppSelect scope/agent selectors with a search bar,
 * domain-scoped discovery diagnostics, conditional capability notices, and
 * SettingsCard groups (Configured, Workspace `.mcp.json`, and Agent built-in read-only
 * with import trigger) paired with a SettingsDashedEmptyState when unconfigured.
 */
import type {
  ExternalMcpServerConfig,
  McpServerState,
  ProviderInstanceConfig,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { Info, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { ExtensionsRefreshButton } from "@/features/extensions/ExtensionDetailParts";
import { ExtensionsDiagnosticsAlert } from "@/features/extensions/ExtensionsDiagnosticsAlert";
import { ExtensionsToolbar } from "@/features/extensions/ExtensionsToolbar";
import { filterMcpDiagnostics } from "@/features/extensions/skillHelpers";
import { getDefaultProviderCapabilities } from "@/lib/providerDescriptors";
import { ExternalMcpRow } from "./ExternalMcpRow";
import { groupMcpServers } from "./mcpHelpers";

export interface ExternalMcpSectionBodyProps {
  workspaces: readonly Workspace[];
  selectedWorkspaceId: string | null;
  onSelectWorkspace: (workspaceId: string | null) => void;
  providerInstances?: readonly ProviderInstanceConfig[];
  selectedProviderInstanceId?: string;
  defaultProviderInstanceId?: string | null;
  onSelectProviderInstance?: (instanceId: string) => void;
  externalMcpSupported?: boolean;
  userConfigs?: readonly ExternalMcpServerConfig[];
  snapshot: WorkspaceExtensionsSnapshot;
  isFetching?: boolean;
  probingServerIds?: ReadonlySet<string>;
  signingInServerIds?: ReadonlySet<string>;
  busy?: boolean;
  onRefresh: () => void;
  onAddServer: () => void;
  onEditServer: (server: McpServerState) => void;
  onCloneServer: (server: McpServerState) => void;
  onDeleteServer: (server: McpServerState) => void;
  onToggleServer: (server: McpServerState, nextEnabled: boolean) => void;
  onProbeServer: (server: McpServerState) => void;
  onImportNativeServer?: (server: McpServerState) => void;
  onOAuthSignIn?: (server: McpServerState) => void;
  onOAuthCancelSignIn?: (server: McpServerState) => void;
  onOAuthSignOut?: (server: McpServerState) => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

// Resolves dual-track external MCP support preferring live/snapshot capability over static provider baseline.
function resolveExternalMcpSupported(params: {
  externalMcpSupported?: boolean;
  snapshot: WorkspaceExtensionsSnapshot;
  providerInstances?: readonly ProviderInstanceConfig[];
  selectedProviderInstanceId?: string;
}): boolean {
  if (params.externalMcpSupported !== undefined) {
    return params.externalMcpSupported;
  }
  if (
    params.snapshot.providerInstanceId &&
    (!params.selectedProviderInstanceId ||
      params.snapshot.providerInstanceId === params.selectedProviderInstanceId)
  ) {
    return params.snapshot.providerSupportsExternalMcp;
  }
  if (params.providerInstances && params.selectedProviderInstanceId) {
    const selected = params.providerInstances.find(
      (inst) => inst.id === params.selectedProviderInstanceId,
    );
    if (selected) {
      return getDefaultProviderCapabilities(selected.providerKind).externalMcp;
    }
  }
  return params.snapshot.providerSupportsExternalMcp;
}

interface ConfiguredMcpSectionProps {
  servers: readonly McpServerState[];
  userConfigById: ReadonlyMap<string, ExternalMcpServerConfig>;
  probingServerIds: ReadonlySet<string>;
  signingInServerIds: ReadonlySet<string>;
  isFetching: boolean;
  busy: boolean;
  hasImportableNative: boolean;
  onRefresh: () => void;
  onAddServer: () => void;
  onToggleServer: (server: McpServerState, nextEnabled: boolean) => void;
  onProbeServer: (server: McpServerState) => void;
  onEditServer: (server: McpServerState) => void;
  onCloneServer: (server: McpServerState) => void;
  onDeleteServer: (server: McpServerState) => void;
  onOAuthSignIn?: (server: McpServerState) => void;
  onOAuthCancelSignIn?: (server: McpServerState) => void;
  onOAuthSignOut?: (server: McpServerState) => void;
}

// Renders the user-configured MCP section with group header actions, card list, or dashed empty state.
function ConfiguredMcpSection({
  servers,
  userConfigById,
  probingServerIds,
  signingInServerIds,
  isFetching,
  busy,
  hasImportableNative,
  onRefresh,
  onAddServer,
  onToggleServer,
  onProbeServer,
  onEditServer,
  onCloneServer,
  onDeleteServer,
  onOAuthSignIn,
  onOAuthCancelSignIn,
  onOAuthSignOut,
}: ConfiguredMcpSectionProps) {
  const { t } = useTranslation();

  return (
    <section className="flex flex-col gap-3">
      <SettingsResourceGroupHeader
        title={t("extensions.mcp.sectionUserTitle")}
        count={servers.length}
        actions={
          <>
            <ExtensionsRefreshButton
              isFetching={isFetching}
              testId="mcp-refresh-btn"
              mode="icon"
              onRefresh={onRefresh}
            />

            {servers.length > 0 && (
              <Button
                type="button"
                variant="outline"
                size="lg"
                disabled={busy}
                data-testid="mcp-add-server-btn"
                onClick={onAddServer}
              >
                <Plus data-icon="inline-start" />
                {t("extensions.mcp.newServer")}
              </Button>
            )}
          </>
        }
      />

      {servers.length > 0 ? (
        <SettingsCard testId="mcp-user-section" className="divide-border/50">
          {servers.map((server) => (
            <ExternalMcpRow
              key={server.id}
              server={server}
              userConfig={userConfigById.get(server.id)}
              isProbing={probingServerIds.has(server.id)}
              isSigningIn={signingInServerIds.has(server.id)}
              disabledActions={busy}
              onToggleEnabled={onToggleServer}
              onProbe={onProbeServer}
              onEdit={onEditServer}
              onClone={onCloneServer}
              onDelete={onDeleteServer}
              onOAuthSignIn={onOAuthSignIn}
              onOAuthCancelSignIn={onOAuthCancelSignIn}
              onOAuthSignOut={onOAuthSignOut}
            />
          ))}
        </SettingsCard>
      ) : (
        <SettingsDashedEmptyState
          testId="mcp-user-empty-state"
          title={t("extensions.mcp.emptyConfiguredTitle")}
          description={
            hasImportableNative
              ? t("extensions.mcp.emptyConfiguredWithNativeDescription")
              : t("extensions.mcp.emptyConfiguredDescription")
          }
          action={
            <Button
              type="button"
              variant="default"
              size="lg"
              disabled={busy}
              data-testid="mcp-empty-add-server-btn"
              onClick={onAddServer}
            >
              <Plus data-icon="inline-start" />
              {t("extensions.mcp.addServer")}
            </Button>
          }
        />
      )}
    </section>
  );
}

// Presentational External MCP settings view shared by `ExternalMcpSection`.
export function ExternalMcpSectionBody({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId = null,
  onSelectProviderInstance,
  externalMcpSupported,
  userConfigs,
  snapshot,
  isFetching = false,
  probingServerIds = EMPTY_SET,
  signingInServerIds = EMPTY_SET,
  busy = false,
  onRefresh,
  onAddServer,
  onEditServer,
  onCloneServer,
  onDeleteServer,
  onToggleServer,
  onProbeServer,
  onImportNativeServer,
  onOAuthSignIn,
  onOAuthCancelSignIn,
  onOAuthSignOut,
}: ExternalMcpSectionBodyProps) {
  const { t } = useTranslation();
  const [searchQuery, setSearchQuery] = useState("");

  const userConfigById = useMemo(
    () => new Map((userConfigs ?? []).map((cfg) => [cfg.id, cfg])),
    [userConfigs],
  );
  const grouped = useMemo(
    () => groupMcpServers(snapshot.mcpServers, searchQuery, userConfigById),
    [searchQuery, snapshot.mcpServers, userConfigById],
  );
  const mcpDiagnostics = useMemo(
    () =>
      filterMcpDiagnostics(snapshot.diagnostics).filter(
        (diag) =>
          selectedWorkspaceId !== null ||
          !diag.code.startsWith("workspace_mcp_"),
      ),
    [selectedWorkspaceId, snapshot.diagnostics],
  );

  const isSearching = searchQuery.trim().length > 0;
  const visibleWorkspaceServers = selectedWorkspaceId
    ? grouped.workspaceDeclaration
    : [];
  const visibleTotalCount =
    grouped.userPamu.length +
    visibleWorkspaceServers.length +
    grouped.providerNative.length;
  const hasImportableNative = grouped.providerNative.some((srv) =>
    Boolean(srv.nativeImportPreview),
  );

  const showExternalMcpUnsupportedNotice = !resolveExternalMcpSupported({
    externalMcpSupported,
    snapshot,
    providerInstances,
    selectedProviderInstanceId,
  });

  const showConfiguredSection = !isSearching || grouped.userPamu.length > 0;
  const showWorkspaceRefresh =
    !showConfiguredSection && visibleWorkspaceServers.length > 0;
  const showNativeRefresh =
    !showConfiguredSection &&
    visibleWorkspaceServers.length === 0 &&
    grouped.providerNative.length > 0;

  return (
    <div data-testid="external-mcp-section" className="flex flex-col gap-6">
      <SettingsPageHeader title={t("extensions.mcp.title")} />

      <ExtensionsToolbar
        workspaces={workspaces}
        selectedWorkspaceId={selectedWorkspaceId}
        onSelectWorkspace={onSelectWorkspace}
        scopeTestId="mcp-scope-selector"
        providerInstances={providerInstances}
        selectedProviderInstanceId={selectedProviderInstanceId}
        defaultProviderInstanceId={defaultProviderInstanceId}
        onSelectProviderInstance={onSelectProviderInstance}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
        searchPlaceholder={t("extensions.mcp.searchPlaceholder")}
        searchAriaLabel={t("extensions.mcp.searchLabel")}
      />

      <ExtensionsDiagnosticsAlert kind="mcp" diagnostics={mcpDiagnostics} />

      {showExternalMcpUnsupportedNotice && (
        <StatusAlert
          tone="neutral"
          density="compact"
          icon={<Info />}
          title={t("extensions.mcp.externalMcpUnsupportedTitle")}
          description={t("extensions.mcp.externalMcpUnsupportedDescription")}
          data-testid="external-mcp-unsupported-notice"
        />
      )}

      {isSearching && visibleTotalCount === 0 ? (
        <SettingsDashedEmptyState
          testId="mcp-all-empty-state"
          title={t("extensions.noMatchingResults")}
          action={
            <ExtensionsRefreshButton
              isFetching={isFetching}
              testId="mcp-refresh-btn"
              mode="button"
              onRefresh={onRefresh}
            />
          }
        />
      ) : (
        <div className="flex flex-col gap-6">
          {showConfiguredSection && (
            <ConfiguredMcpSection
              servers={grouped.userPamu}
              userConfigById={userConfigById}
              probingServerIds={probingServerIds}
              signingInServerIds={signingInServerIds}
              isFetching={isFetching}
              busy={busy}
              hasImportableNative={hasImportableNative}
              onRefresh={onRefresh}
              onAddServer={onAddServer}
              onToggleServer={onToggleServer}
              onProbeServer={onProbeServer}
              onEditServer={onEditServer}
              onCloneServer={onCloneServer}
              onDeleteServer={onDeleteServer}
              onOAuthSignIn={onOAuthSignIn}
              onOAuthCancelSignIn={onOAuthCancelSignIn}
              onOAuthSignOut={onOAuthSignOut}
            />
          )}

          {visibleWorkspaceServers.length > 0 && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.mcp.sectionWorkspaceTitle")}
                count={visibleWorkspaceServers.length}
                actions={
                  showWorkspaceRefresh ? (
                    <ExtensionsRefreshButton
                      isFetching={isFetching}
                      testId="mcp-refresh-btn"
                      mode="icon"
                      onRefresh={onRefresh}
                    />
                  ) : undefined
                }
              />
              {snapshot.workspaceMcpTruncated && (
                <StatusAlert
                  tone="warning"
                  density="compact"
                  title={t("extensions.mcp.workspaceTruncatedHint")}
                />
              )}
              <SettingsCard
                testId="mcp-workspace-section"
                className="divide-border/50"
              >
                {visibleWorkspaceServers.map((server) => (
                  <ExternalMcpRow
                    key={server.id}
                    server={server}
                    isProbing={probingServerIds.has(server.id)}
                    disabledActions={busy}
                    onToggleEnabled={onToggleServer}
                    onProbe={onProbeServer}
                  />
                ))}
              </SettingsCard>
            </section>
          )}

          {grouped.providerNative.length > 0 && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.mcp.sectionNativeTitle")}
                count={grouped.providerNative.length}
                actions={
                  showNativeRefresh ? (
                    <ExtensionsRefreshButton
                      isFetching={isFetching}
                      testId="mcp-refresh-btn"
                      mode="icon"
                      onRefresh={onRefresh}
                    />
                  ) : undefined
                }
              />
              <SettingsCard
                testId="mcp-native-section"
                className="divide-border/50"
              >
                {grouped.providerNative.map((server) => (
                  <ExternalMcpRow
                    key={server.id}
                    server={server}
                    disabledActions={busy}
                    onImport={onImportNativeServer}
                  />
                ))}
              </SettingsCard>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
