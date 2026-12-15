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
import { cn } from "cn";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Folder,
  GitBranch,
  Globe,
  Info,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldOff,
} from "lucide-react";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ExtensionsProviderSelector } from "../ExtensionsProviderSelector";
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

// Presentational External MCP settings view shared by `ExternalMcpSection`.
export function ExternalMcpSectionBody({
  workspaces,
  selectedWorkspaceId,
  onSelectWorkspace,
  providerInstances,
  selectedProviderInstanceId,
  defaultProviderInstanceId = null,
  onSelectProviderInstance,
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
  const activeWorkspace = workspaces.find((w) => w.id === selectedWorkspaceId);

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

  return (
    <div data-testid="external-mcp-section" className="flex flex-col gap-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-col gap-1.5">
          <h1 className="text-xl font-semibold tracking-tight text-foreground">
            {t("extensions.mcp.title")}
          </h1>
          <p className="text-sm text-muted-foreground">
            {t("extensions.mcp.description")}
          </p>
        </div>

        <Button
          type="button"
          size="sm"
          disabled={busy}
          data-testid="mcp-add-server-btn"
          onClick={onAddServer}
          className="gap-1.5"
        >
          <Plus className="size-3.5" />
          <span>{t("extensions.mcp.addServer")}</span>
        </Button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  aria-label={t("extensions.scopeSelectorLabel")}
                  data-testid="mcp-scope-selector"
                  className="h-8 gap-2 bg-surface px-3 font-normal"
                />
              }
            >
              {activeWorkspace ? (
                <Folder className="size-3.5 text-muted-foreground" />
              ) : (
                <Globe className="size-3.5 text-muted-foreground" />
              )}
              <span className="max-w-44 truncate">
                {activeWorkspace
                  ? activeWorkspace.name
                  : t("extensions.scopeUserGlobal")}
              </span>
              <ChevronDown className="size-3.5 text-subtle-foreground" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent
              align="start"
              side="bottom"
              sideOffset={6}
              className="w-56 rounded-lg p-1.5"
            >
              <DropdownMenuGroup>
                <AppDropdownMenuItem
                  onClick={() => onSelectWorkspace(null)}
                  className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                >
                  <span className="inline-flex items-center gap-2">
                    <Globe className="size-3.5 text-muted-foreground" />
                    <span>{t("extensions.scopeUserGlobal")}</span>
                  </span>
                  {selectedWorkspaceId === null && (
                    <Check className="size-3.5 shrink-0 text-foreground" />
                  )}
                </AppDropdownMenuItem>
                {workspaces.map((ws) => (
                  <AppDropdownMenuItem
                    key={ws.id}
                    onClick={() => onSelectWorkspace(ws.id)}
                    className="flex items-center justify-between gap-2 rounded-md px-2.5 py-2"
                  >
                    <span className="inline-flex min-w-0 items-center gap-2">
                      <Folder className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="truncate">{ws.name}</span>
                    </span>
                    {selectedWorkspaceId === ws.id && (
                      <Check className="size-3.5 shrink-0 text-foreground" />
                    )}
                  </AppDropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </AppDropdownMenuContent>
          </DropdownMenu>

          <ExtensionsProviderSelector
            instances={providerInstances}
            selectedInstanceId={selectedProviderInstanceId}
            defaultInstanceId={defaultProviderInstanceId}
            onSelectInstance={onSelectProviderInstance}
          />

          <AppInputGroup className="h-8 w-56">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              value={searchQuery}
              aria-label={t("extensions.mcp.searchLabel")}
              placeholder={t("extensions.mcp.searchPlaceholder")}
              onChange={(event) => setSearchQuery(event.target.value)}
            />
          </AppInputGroup>
        </div>

        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={isFetching}
          data-testid="mcp-refresh-btn"
          onClick={onRefresh}
          className="h-8 gap-1.5 px-3"
        >
          <RefreshCw className={cn("size-3.5", isFetching && "animate-spin")} />
          <span>{t("extensions.refresh")}</span>
        </Button>
      </div>

      <StatusAlert
        tone="neutral"
        density="compact"
        icon={<Info />}
        title={t("extensions.mcp.piUnsupportedTitle")}
        description={t("extensions.mcp.piUnsupportedDescription")}
        data-testid="pi-mcp-unsupported-notice"
      />

      {snapshot.isManagedWorktree && (
        <div
          data-testid="mcp-worktree-shared-banner"
          className="flex items-start gap-2 rounded-xl border border-border-subtle bg-info-surface px-4 py-2.5 text-xs text-info-surface-foreground"
        >
          <GitBranch className="mt-0.5 size-3.5 shrink-0" />
          <span>{t("extensions.mcp.worktreeSharedTrustBanner")}</span>
        </div>
      )}

      {untrustedWorkspaceServers.length > 0 && (
        <div
          data-testid="mcp-untrusted-banner"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border-subtle bg-warning-surface px-4 py-3 text-warning-surface-foreground"
        >
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <ShieldAlert className="mt-0.5 size-4 shrink-0" />
            <div className="flex flex-col gap-0.5">
              <span className="text-sm font-medium">
                {t("extensions.mcp.untrustedBannerTitle", {
                  count: untrustedWorkspaceServers.length,
                })}
              </span>
              {hasStaleWorkspaceServers && (
                <span className="text-xs">
                  {t("extensions.mcp.untrustedBannerStaleHint")}
                </span>
              )}
            </div>
          </div>
          <Button
            type="button"
            size="xs"
            disabled={busy}
            data-testid="mcp-review-all-btn"
            onClick={() => onOpenReview(workspaceServersAll)}
          >
            {t("extensions.mcp.reviewAll")}
          </Button>
        </div>
      )}

      {snapshot.nativeConfigNotices.length > 0 && (
        <div
          data-testid="mcp-native-config-notices"
          className="flex flex-col gap-1.5 rounded-xl border border-border-subtle bg-warning-surface px-4 py-3 text-xs text-warning-surface-foreground"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <AlertTriangle className="size-3.5 shrink-0" />
            <span>{t("extensions.mcp.nativeConfigNoticeTitle")}</span>
          </div>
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
                ({notice.provider}): {notice.summary}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Section 1: Pamu User External MCP */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {t("extensions.mcp.sectionUserTitle")}
          </h2>
          <span className="text-xs text-subtle-foreground">
            {grouped.userPamu.length}
          </span>
        </div>
        <div
          data-testid="mcp-user-section"
          className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel"
        >
          {grouped.userPamu.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.mcp.sectionUserEmpty")}
            </p>
          ) : (
            grouped.userPamu.map((server) => (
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
            ))
          )}
        </div>
      </section>

      {/* Section 2: Workspace Discovered MCP (.mcp.json) */}
      <section className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <h2 className="text-sm font-semibold text-foreground">
              {t("extensions.mcp.sectionWorkspaceTitle")}
            </h2>
            <span className="text-xs text-subtle-foreground">
              {grouped.workspaceDeclaration.length}
            </span>
          </div>
          {selectedWorkspaceId && hasTrustedWorkspaceServers && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={busy}
              data-testid="mcp-revoke-all-workspace-btn"
              onClick={onRevokeAllWorkspace}
              className="gap-1 text-destructive"
            >
              <ShieldOff className="size-3" />
              <span>{t("extensions.mcp.revokeAll")}</span>
            </Button>
          )}
        </div>
        {snapshot.workspaceMcpTruncated && (
          <p className="rounded-lg bg-warning-surface px-3 py-1.5 text-xs text-warning-surface-foreground">
            {t("extensions.mcp.workspaceTruncatedHint")}
          </p>
        )}
        <div
          data-testid="mcp-workspace-section"
          className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel"
        >
          {!selectedWorkspaceId ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.mcp.sectionWorkspaceGlobalHint")}
            </p>
          ) : grouped.workspaceDeclaration.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.mcp.sectionWorkspaceEmpty")}
            </p>
          ) : (
            grouped.workspaceDeclaration.map((server) => (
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
            ))
          )}
        </div>
      </section>

      {/* Section 3: Provider Native MCP (Read-only with one-click import) */}
      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-foreground">
            {t("extensions.mcp.sectionNativeTitle")}
          </h2>
          <span className="text-xs text-subtle-foreground">
            {grouped.providerNative.length}
          </span>
        </div>
        <div
          data-testid="mcp-native-section"
          className="flex flex-col divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel"
        >
          {grouped.providerNative.length === 0 ? (
            <p className="px-4 py-5 text-sm text-muted-foreground">
              {t("extensions.mcp.sectionNativeEmpty")}
            </p>
          ) : (
            grouped.providerNative.map((server) => (
              <ExternalMcpRow
                key={server.id}
                server={server}
                disabledActions={busy}
                onImport={onImportNativeServer}
              />
            ))
          )}
        </div>
      </section>
    </div>
  );
}
