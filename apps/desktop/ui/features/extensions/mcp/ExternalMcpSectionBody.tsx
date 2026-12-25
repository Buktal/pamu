/**
 * Presentational view body for Settings -> Extensions -> External MCP.
 * Renders scope/provider/search toolbar, workspace trust banners, and the three MCP lists
 * (Pamu User External MCP, Workspace `.mcp.json`, and Provider Native read-only with import trigger).
 */
import type {
  McpServerState,
  ProviderInstanceConfig,
  Workspace,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import {
  AlertTriangle,
  GitBranch,
  Info,
  Plus,
  ShieldAlert,
  ShieldOff,
} from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { EmptyState } from "@/components/EmptyState";
import { SettingsPageHeader } from "@/components/SettingsLayout";
import { StatusAlert } from "@/components/StatusAlert";
import { ExtensionsToolbar } from "@/features/extensions/ExtensionsToolbar";
import { localizeBackendNotice } from "@/i18n";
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
  snapshot,
  workspaceServersAll,
  untrustedWorkspaceServers,
  hasStaleWorkspaceServers,
  busy,
  onOpenReview,
}: ExternalMcpStatusBannersProps) {
  const { t } = useTranslation();

  return (
    <>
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

      {snapshot.isManagedWorktree && (
        <StatusAlert
          tone="info"
          density="compact"
          data-testid="mcp-worktree-shared-banner"
          icon={<GitBranch />}
          title={t("extensions.mcp.worktreeSharedTrustBanner")}
        />
      )}

      {untrustedWorkspaceServers.length > 0 && (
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

      {snapshot.nativeConfigNotices.length > 0 && (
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
    </>
  );
}

// Renders one non-empty grouped MCP list section with count and optional header action/notice.
function McpServerGroupSection({
  title,
  count,
  listTestId,
  headerAction,
  notice,
  children,
}: {
  title: string;
  count: number;
  listTestId: string;
  headerAction?: ReactNode;
  notice?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex h-7 items-center gap-1.5 text-base font-medium text-foreground">
          <span>{title}</span>
          <span className="text-sm font-normal text-muted-foreground">
            {count}
          </span>
        </h2>
        {headerAction}
      </div>
      {notice}
      <div
        data-testid={listTestId}
        className="divide-y divide-border/50 overflow-hidden rounded-xl bg-surface"
      >
        {children}
      </div>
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

  const grouped = useMemo(
    () => groupMcpServers(snapshot.mcpServers, searchQuery),
    [searchQuery, snapshot.mcpServers],
  );

  const workspaceServersAll = useMemo(
    () =>
      snapshot.mcpServers.filter(
        (srv) => srv.source === "workspace_declaration",
      ),
    [snapshot.mcpServers],
  );
  const untrustedWorkspaceServers = useMemo(
    () =>
      workspaceServersAll.filter(
        (srv) =>
          srv.trustStatus === "untrusted" ||
          srv.trustStatus === "stale_digest" ||
          srv.trustStatus === "revoked",
      ),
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

  return (
    <div data-testid="external-mcp-section" className="flex flex-col gap-6">
      <SettingsPageHeader
        title={t("extensions.mcp.title")}
        description={t("extensions.mcp.description")}
        actions={
          <Button
            type="button"
            variant="outline"
            size="lg"
            disabled={busy}
            data-testid="mcp-add-server-btn"
            onClick={onAddServer}
          >
            <Plus data-icon="inline-start" />
            {t("extensions.mcp.addServer")}
          </Button>
        }
      />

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
        isFetching={isFetching}
        onRefresh={onRefresh}
        refreshTestId="mcp-refresh-btn"
      />

      <ExternalMcpStatusBanners
        showExternalMcpUnsupportedNotice={showExternalMcpUnsupportedNotice}
        snapshot={snapshot}
        workspaceServersAll={workspaceServersAll}
        untrustedWorkspaceServers={untrustedWorkspaceServers}
        hasStaleWorkspaceServers={hasStaleWorkspaceServers}
        busy={busy}
        onOpenReview={onOpenReview}
      />

      {grouped.userPamu.length === 0 &&
      grouped.providerNative.length === 0 &&
      (!selectedWorkspaceId || grouped.workspaceDeclaration.length === 0) ? (
        <EmptyState
          data-testid="mcp-all-empty-state"
          title={
            searchQuery.trim().length > 0
              ? t("extensions.noMatchingResults")
              : t("extensions.mcp.sectionUserEmpty")
          }
        />
      ) : (
        <>
          {grouped.userPamu.length > 0 && (
            <McpServerGroupSection
              title={t("extensions.mcp.sectionUserTitle")}
              count={grouped.userPamu.length}
              listTestId="mcp-user-section"
            >
              {grouped.userPamu.map((server) => (
                <ExternalMcpRow
                  key={server.id}
                  server={server}
                  isProbing={probingServerIds.has(server.id)}
                  disabledActions={busy}
                  onToggleEnabled={onToggleServer}
                  onProbe={onProbeServer}
                  onEdit={onEditServer}
                  onClone={onCloneServer}
                  onDelete={onDeleteServer}
                />
              ))}
            </McpServerGroupSection>
          )}

          {selectedWorkspaceId && grouped.workspaceDeclaration.length > 0 && (
            <McpServerGroupSection
              title={t("extensions.mcp.sectionWorkspaceTitle")}
              count={grouped.workspaceDeclaration.length}
              listTestId="mcp-workspace-section"
              headerAction={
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
              notice={
                snapshot.workspaceMcpTruncated ? (
                  <StatusAlert
                    tone="warning"
                    density="compact"
                    title={t("extensions.mcp.workspaceTruncatedHint")}
                  />
                ) : undefined
              }
            >
              {grouped.workspaceDeclaration.map((server) => (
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
            </McpServerGroupSection>
          )}

          {grouped.providerNative.length > 0 && (
            <McpServerGroupSection
              title={t("extensions.mcp.sectionNativeTitle")}
              count={grouped.providerNative.length}
              listTestId="mcp-native-section"
            >
              {grouped.providerNative.map((server) => (
                <ExternalMcpRow
                  key={server.id}
                  server={server}
                  disabledActions={busy}
                  onImport={onImportNativeServer}
                />
              ))}
            </McpServerGroupSection>
          )}
        </>
      )}
    </div>
  );
}
