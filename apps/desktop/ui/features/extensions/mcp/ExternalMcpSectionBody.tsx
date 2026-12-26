/**
 * Presentational view body for Settings -> Extensions -> External MCP.
 * Renders a bare page heading, AppSelect scope/agent selectors with a search bar,
 * domain-scoped discovery diagnostics, conditional trust/capability notices, and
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
import { cn } from "cn";
import {
  AlertTriangle,
  GitBranch,
  Info,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldOff,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { ExtensionsDiagnosticsAlert } from "@/features/extensions/ExtensionsDiagnosticsAlert";
import { ExtensionsToolbar } from "@/features/extensions/ExtensionsToolbar";
import { filterMcpDiagnostics } from "@/features/extensions/skillHelpers";
import { localizeBackendNotice } from "@/i18n";
import { getDefaultProviderCapabilities } from "@/lib/providerDescriptors";
import { ExternalMcpRow } from "./ExternalMcpRow";
import { groupMcpServers, isMcpTrustActionRequired } from "./mcpHelpers";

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
  busy?: boolean;
  onRefresh: () => void;
  onAddServer: () => void;
  onEditServer: (server: McpServerState) => void;
  onCloneServer: (server: McpServerState) => void;
  onDeleteServer: (server: McpServerState) => void;
  onToggleServer: (server: McpServerState, nextEnabled: boolean) => void;
  onProbeServer: (server: McpServerState) => void;
  onOpenReview: (servers: readonly McpServerState[]) => void;
  onRevokeServer: (server: McpServerState) => void;
  onRevokeAllWorkspace: () => void;
  onImportNativeServer?: (server: McpServerState) => void;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

interface ExternalMcpStatusBannersProps {
  showExternalMcpUnsupportedNotice: boolean;
  isWorkspaceScope: boolean;
  snapshot: WorkspaceExtensionsSnapshot;
  workspaceServersAll: readonly McpServerState[];
  untrustedWorkspaceServers: readonly McpServerState[];
  hasStaleWorkspaceServers: boolean;
  busy: boolean;
  onOpenReview: (servers: readonly McpServerState[]) => void;
}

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

// Renders capability support notice, shared worktree trust banner, untrusted workspace alert, and native config warnings.
function ExternalMcpStatusBanners({
  showExternalMcpUnsupportedNotice,
  isWorkspaceScope,
  snapshot,
  workspaceServersAll,
  untrustedWorkspaceServers,
  hasStaleWorkspaceServers,
  busy,
  onOpenReview,
}: ExternalMcpStatusBannersProps) {
  const { t } = useTranslation();
  const showWorktreeBanner =
    isWorkspaceScope &&
    snapshot.isManagedWorktree &&
    workspaceServersAll.length > 0;
  const showUntrustedBanner =
    isWorkspaceScope && untrustedWorkspaceServers.length > 0;
  const showNativeConfigNotices =
    isWorkspaceScope && snapshot.nativeConfigNotices.length > 0;
  const hasBanner =
    showExternalMcpUnsupportedNotice ||
    showWorktreeBanner ||
    showUntrustedBanner ||
    showNativeConfigNotices;
  if (!hasBanner) return null;

  return (
    <div className="flex flex-col gap-3">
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

      {showWorktreeBanner && (
        <StatusAlert
          tone="neutral"
          density="compact"
          data-testid="mcp-worktree-shared-banner"
          icon={<GitBranch />}
          title={t("extensions.mcp.worktreeSharedTrustBanner")}
        />
      )}

      {showUntrustedBanner && (
        <StatusAlert
          tone="warning"
          data-testid="mcp-untrusted-banner"
          icon={<ShieldAlert />}
          title={t("extensions.mcp.untrustedBannerTitle", {
            count: untrustedWorkspaceServers.length,
          })}
          description={
            hasStaleWorkspaceServers
              ? t("extensions.mcp.untrustedBannerStaleHint")
              : undefined
          }
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              data-testid="mcp-review-all-btn"
              onClick={() => onOpenReview(workspaceServersAll)}
            >
              {t("extensions.mcp.reviewAll")}
            </Button>
          }
        />
      )}

      {showNativeConfigNotices && (
        <StatusAlert
          tone="warning"
          density="compact"
          data-testid="mcp-native-config-notices"
          icon={<AlertTriangle />}
          title={t("extensions.mcp.nativeConfigNoticeTitle")}
          description={
            <div className="flex flex-col gap-1">
              <p>{t("extensions.mcp.nativeConfigNoticeSubtitle")}</p>
              <ul className="flex flex-col gap-1 pl-4">
                {snapshot.nativeConfigNotices.map((notice) => (
                  <li
                    key={`${notice.provider}-${notice.relativePath}`}
                    className="list-disc"
                  >
                    <span className="font-mono font-medium">
                      {notice.relativePath}
                    </span>{" "}
                    ({notice.provider}):{" "}
                    {localizeBackendNotice(notice.summary, t)}
                  </li>
                ))}
              </ul>
            </div>
          }
        />
      )}
    </div>
  );
}

interface ConfiguredMcpSectionProps {
  servers: readonly McpServerState[];
  userConfigById: ReadonlyMap<string, ExternalMcpServerConfig>;
  probingServerIds: ReadonlySet<string>;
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
}

// Renders the user-configured MCP section with group header actions, card list, or dashed empty state.
function ConfiguredMcpSection({
  servers,
  userConfigById,
  probingServerIds,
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
}: ConfiguredMcpSectionProps) {
  const { t } = useTranslation();

  return (
    <section className="flex flex-col gap-3">
      <SettingsResourceGroupHeader
        title={t("extensions.mcp.sectionUserTitle")}
        count={servers.length}
        actions={
          <>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-lg"
                    disabled={isFetching}
                    aria-label={t("extensions.refresh")}
                    data-testid="mcp-refresh-btn"
                    onClick={onRefresh}
                  />
                }
              >
                <RefreshCw
                  className={cn(
                    "size-3.5",
                    isFetching && "animate-spin motion-reduce:animate-none",
                  )}
                />
              </TooltipTrigger>
              <AppTooltipContent>{t("extensions.refresh")}</AppTooltipContent>
            </Tooltip>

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
              disabledActions={busy}
              onToggleEnabled={onToggleServer}
              onProbe={onProbeServer}
              onEdit={onEditServer}
              onClone={onCloneServer}
              onDelete={onDeleteServer}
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
  busy = false,
  onRefresh,
  onAddServer,
  onEditServer,
  onCloneServer,
  onDeleteServer,
  onToggleServer,
  onProbeServer,
  onOpenReview,
  onRevokeServer,
  onRevokeAllWorkspace,
  onImportNativeServer,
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
      selectedWorkspaceId ? filterMcpDiagnostics(snapshot.diagnostics) : [],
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

  const workspaceServersAll = useMemo(
    () =>
      snapshot.mcpServers.filter(
        (srv) => srv.source === "workspace_declaration",
      ),
    [snapshot.mcpServers],
  );
  const untrustedWorkspaceServers = useMemo(
    () => workspaceServersAll.filter(isMcpTrustActionRequired),
    [workspaceServersAll],
  );
  const hasStaleWorkspaceServers = untrustedWorkspaceServers.some(
    (srv) => srv.trustStatus === "stale_digest",
  );
  const hasTrustedWorkspaceServers = workspaceServersAll.some(
    (srv) => srv.trustStatus === "trusted",
  );
  const showExternalMcpUnsupportedNotice = !resolveExternalMcpSupported({
    externalMcpSupported,
    snapshot,
    providerInstances,
    selectedProviderInstanceId,
  });

  const showConfiguredSection = !isSearching || grouped.userPamu.length > 0;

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

      <ExternalMcpStatusBanners
        showExternalMcpUnsupportedNotice={showExternalMcpUnsupportedNotice}
        isWorkspaceScope={selectedWorkspaceId !== null}
        snapshot={snapshot}
        workspaceServersAll={workspaceServersAll}
        untrustedWorkspaceServers={untrustedWorkspaceServers}
        hasStaleWorkspaceServers={hasStaleWorkspaceServers}
        busy={busy}
        onOpenReview={onOpenReview}
      />

      {isSearching && visibleTotalCount === 0 ? (
        <SettingsDashedEmptyState
          testId="mcp-all-empty-state"
          title={t("extensions.noMatchingResults")}
        />
      ) : (
        <div className="flex flex-col gap-6">
          {showConfiguredSection && (
            <ConfiguredMcpSection
              servers={grouped.userPamu}
              userConfigById={userConfigById}
              probingServerIds={probingServerIds}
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
            />
          )}

          {visibleWorkspaceServers.length > 0 && (
            <section className="flex flex-col gap-3">
              <SettingsResourceGroupHeader
                title={t("extensions.mcp.sectionWorkspaceTitle")}
                count={visibleWorkspaceServers.length}
                actions={
                  hasTrustedWorkspaceServers ? (
                    <Button
                      type="button"
                      variant="destructive-outline"
                      size="sm"
                      disabled={busy}
                      data-testid="mcp-revoke-all-workspace-btn"
                      onClick={onRevokeAllWorkspace}
                    >
                      <ShieldOff data-icon="inline-start" />
                      {t("extensions.mcp.revokeAll")}
                    </Button>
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
                    onReview={(srv) => onOpenReview([srv])}
                    onRevoke={onRevokeServer}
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
