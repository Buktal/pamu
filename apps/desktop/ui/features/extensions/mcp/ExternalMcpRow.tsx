/**
 * Presentational row for one external MCP server in Settings -> Extensions -> External MCP.
 * Displays an icon backplate with corner status indicator, conflict/stale semantic badges,
 * single-line technical metadata, click-to-edit for user servers, compact right-aligned actions
 * (connected tools toggle, probe icon button, overflow menu, enable switch), and inline diagnostics.
 */
import type {
  ExternalMcpServerConfig,
  McpConflictState,
  McpServerState,
  McpServerStatus,
  McpToolSummary,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  LoaderCircle,
  LogIn,
  LogOut,
  MoreHorizontal,
  Pencil,
  Plug,
  PlugZap,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { Collapsible, SmoothCollapsibleContent } from "@/components/motion";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { McpFailureDiagnosticPopover } from "./McpFailureDiagnosticPopover";
import { formatMcpServerSummary } from "./mcpHelpers";

export interface McpToolsListPanelProps {
  serverId: string;
  tools: readonly McpToolSummary[];
}

// Read-only expandable list of discovered MCP tools and descriptions for a connected server.
export function McpToolsListPanel({ serverId, tools }: McpToolsListPanelProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid={`mcp-tools-list-${serverId}`}
      className="rounded-lg bg-surface-recessed p-2.5"
    >
      <div className="mb-1.5 text-xs font-medium text-muted-foreground">
        {t("extensions.mcp.toolsListTitle", {
          count: tools.length,
        })}
      </div>
      {tools.length === 0 ? (
        <p className="text-xs text-subtle-foreground">
          {t("extensions.mcp.toolsListEmpty")}
        </p>
      ) : (
        <ul className="flex max-h-56 flex-col divide-y divide-border/50 overflow-y-auto pr-1">
          {tools.map((tool) => (
            <li
              key={tool.name}
              data-testid={`mcp-tool-item-${serverId}-${tool.name}`}
              className="flex flex-col gap-0.5 py-1.5 first:pt-0 last:pb-0"
            >
              <span className="font-mono text-xs font-medium text-foreground">
                {tool.name}
              </span>
              {tool.description?.trim() && (
                <p className="text-xs text-subtle-foreground">
                  {tool.description.trim()}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export interface ExternalMcpRowProps {
  server: McpServerState;
  userConfig?: ExternalMcpServerConfig | null;
  isProbing?: boolean;
  isSigningIn?: boolean;
  disabledActions?: boolean;
  onToggleEnabled?: (server: McpServerState, nextEnabled: boolean) => void;
  onProbe?: (server: McpServerState) => void;
  onEdit?: (server: McpServerState) => void;
  onClone?: (server: McpServerState) => void;
  onDelete?: (server: McpServerState) => void;
  onImport?: (server: McpServerState) => void;
  onOAuthSignIn?: (server: McpServerState) => void;
  onOAuthCancelSignIn?: (server: McpServerState) => void;
  onOAuthSignOut?: (server: McpServerState) => void;
}

// Maps structured MCP lifecycle status to its DESIGN.md semantic status dot class.
function statusDotClass(status: McpServerStatus): string {
  switch (status) {
    case "connected":
      return "bg-success";
    case "connecting":
      return "bg-info";
    case "failed":
      return "bg-destructive";
    case "disabled":
      return "border border-control-border bg-transparent";
    case "disconnected":
      return "bg-subtle-foreground";
  }
}

// Maps conflict governance state to its semantic StatusBadge tone.
function conflictBadgeTone(conflict: McpConflictState): StatusBadgeTone {
  switch (conflict) {
    case "overriding_native":
      return "info";
    case "deduped_identical":
    case "none":
      return "neutral";
    case "coexists_with_native":
    case "shadowed_by_user":
    case "shadowed_by_pamu":
      return "warning";
  }
}

// Renders the inline OAuth sign-in or cancel button only when sign-in is needed, expired, or active.
function ExternalMcpOAuthInlineAction({
  server,
  isSigningIn,
  disabledActions,
  onOAuthSignIn,
  onOAuthCancelSignIn,
}: {
  server: McpServerState;
  isSigningIn: boolean;
  disabledActions: boolean;
  onOAuthSignIn?: (server: McpServerState) => void;
  onOAuthCancelSignIn?: (server: McpServerState) => void;
}) {
  const { t } = useTranslation();
  if (server.source !== "user_pamu" || !server.enabled || !server.oauthStatus) {
    return null;
  }
  const activeSigningIn = isSigningIn || server.oauthStatus === "signing_in";
  if (activeSigningIn && onOAuthCancelSignIn) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabledActions}
        data-testid={`mcp-oauth-cancel-btn-${server.id}`}
        onClick={() => onOAuthCancelSignIn(server)}
      >
        <LoaderCircle
          data-icon="inline-start"
          className="animate-spin motion-reduce:animate-none"
        />
        {t("externalMcp.oauth.cancelSignIn")}
      </Button>
    );
  }
  if (
    (server.oauthStatus === "signed_out" || server.oauthStatus === "expired") &&
    onOAuthSignIn
  ) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabledActions}
        data-testid={`mcp-oauth-signin-btn-${server.id}`}
        onClick={() => onOAuthSignIn(server)}
      >
        <LogIn data-icon="inline-start" />
        {server.oauthStatus === "expired"
          ? t("externalMcp.oauth.signInAgain")
          : t("externalMcp.oauth.signIn")}
      </Button>
    );
  }
  return null;
}

interface ExternalMcpRowActionsProps extends ExternalMcpRowProps {
  effectiveStatus: McpServerStatus;
  canProbe: boolean;
  canToggle: boolean;
  toolsExpanded: boolean;
  onToggleTools: () => void;
}

// Renders the right-aligned action cluster for one MCP row according to its source and state.
function ExternalMcpRowActions({
  server,
  effectiveStatus,
  isProbing = false,
  isSigningIn = false,
  disabledActions = false,
  canProbe,
  canToggle,
  toolsExpanded,
  onToggleTools,
  onToggleEnabled,
  onProbe,
  onEdit,
  onClone,
  onDelete,
  onImport,
  onOAuthSignIn,
  onOAuthCancelSignIn,
  onOAuthSignOut,
}: ExternalMcpRowActionsProps) {
  const { t } = useTranslation();
  const isNative = server.source === "provider_native";
  const isUserPamu = server.source === "user_pamu";
  const canOAuthSignOut =
    isUserPamu && server.oauthStatus === "signed_in" && Boolean(onOAuthSignOut);
  const probeLabel = isProbing
    ? t("extensions.mcp.testingConnection")
    : t("extensions.mcp.testConnection");

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <ExternalMcpOAuthInlineAction
        server={server}
        isSigningIn={isSigningIn}
        disabledActions={disabledActions}
        onOAuthSignIn={onOAuthSignIn}
        onOAuthCancelSignIn={onOAuthCancelSignIn}
      />

      {effectiveStatus === "connected" && server.toolCount !== null && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-expanded={toolsExpanded}
          aria-label={t("extensions.mcp.toggleToolsLabel", {
            name: server.name,
            count: server.toolCount,
          })}
          data-testid={`mcp-tool-count-${server.id}`}
          onClick={onToggleTools}
          className="gap-1 font-normal text-muted-foreground hover:text-foreground"
        >
          {toolsExpanded ? (
            <ChevronDown className="size-3 shrink-0" />
          ) : (
            <ChevronRight className="size-3 shrink-0" />
          )}
          <span>
            {t("extensions.mcp.toolCount", { count: server.toolCount })}
          </span>
        </Button>
      )}

      {canProbe && onProbe && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                disabled={disabledActions || isProbing}
                aria-label={probeLabel}
                data-testid={`mcp-probe-btn-${server.id}`}
                onClick={() => onProbe(server)}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            {isProbing ? (
              <LoaderCircle className="animate-spin motion-reduce:animate-none" />
            ) : (
              <PlugZap />
            )}
          </TooltipTrigger>
          <AppTooltipContent>{probeLabel}</AppTooltipContent>
        </Tooltip>
      )}

      {isNative && server.nativeImportPreview && onImport && (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabledActions}
          data-testid={`mcp-import-btn-${server.id}`}
          onClick={() => onImport(server)}
        >
          <Download data-icon="inline-start" />
          {t("extensions.mcp.importToPamu")}
        </Button>
      )}

      {isUserPamu && (onEdit || onClone || canOAuthSignOut || onDelete) && (
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                disabled={disabledActions}
                aria-label={t("extensions.mcp.moreActions")}
                data-testid={`mcp-more-btn-${server.id}`}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <AppDropdownMenuContent align="end" side="bottom" sideOffset={6}>
            <DropdownMenuGroup>
              {onEdit && (
                <AppDropdownMenuItem
                  data-testid={`mcp-edit-btn-${server.id}`}
                  onClick={() => onEdit(server)}
                  className="gap-2"
                >
                  <Pencil className="size-3.5 text-muted-foreground" />
                  <span>{t("extensions.mcp.editServer")}</span>
                </AppDropdownMenuItem>
              )}
              {onClone && (
                <AppDropdownMenuItem
                  data-testid={`mcp-clone-btn-${server.id}`}
                  onClick={() => onClone(server)}
                  className="gap-2"
                >
                  <Copy className="size-3.5 text-muted-foreground" />
                  <span>{t("extensions.mcp.cloneServer")}</span>
                </AppDropdownMenuItem>
              )}
              {canOAuthSignOut && onOAuthSignOut && (
                <AppDropdownMenuItem
                  data-testid={`mcp-oauth-signout-btn-${server.id}`}
                  onClick={() => onOAuthSignOut(server)}
                  className="gap-2"
                >
                  <LogOut className="size-3.5 text-muted-foreground" />
                  <span>{t("externalMcp.oauth.signOut")}</span>
                </AppDropdownMenuItem>
              )}
            </DropdownMenuGroup>
            {(onEdit || onClone || canOAuthSignOut) && onDelete && (
              <DropdownMenuSeparator />
            )}
            {onDelete && (
              <AppDropdownMenuItem
                data-testid={`mcp-delete-btn-${server.id}`}
                onClick={() => onDelete(server)}
                className="gap-2 text-destructive-surface-foreground focus:bg-destructive-surface focus:text-destructive-surface-foreground"
              >
                <Trash2 className="size-3.5" />
                <span>{t("extensions.mcp.deleteServer")}</span>
              </AppDropdownMenuItem>
            )}
          </AppDropdownMenuContent>
        </DropdownMenu>
      )}

      {canToggle && onToggleEnabled && (
        <ToggleSwitch
          checked={server.enabled}
          disabled={disabledActions}
          testId={`mcp-toggle-${server.id}`}
          ariaLabel={t("extensions.mcp.toggleAriaLabel", {
            name: server.name,
          })}
          onCheckedChange={(checked) => onToggleEnabled(server, checked)}
          className="ml-1"
        />
      )}
    </div>
  );
}

// Renders one external MCP server row with status dot, summary, actions, and diagnostics.
export function ExternalMcpRow({
  server,
  userConfig,
  isProbing = false,
  isSigningIn = false,
  disabledActions = false,
  onToggleEnabled,
  onProbe,
  onEdit,
  onClone,
  onDelete,
  onImport,
  onOAuthSignIn,
  onOAuthCancelSignIn,
  onOAuthSignOut,
}: ExternalMcpRowProps) {
  const { t } = useTranslation();
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const effectiveStatus: McpServerStatus = isProbing
    ? "connecting"
    : server.status;
  const isNative = server.source === "provider_native";
  const isUserPamu = server.source === "user_pamu";
  const canProbe =
    !isNative &&
    server.enabled &&
    effectiveStatus !== "disabled" &&
    Boolean(onProbe);
  const canToggle = !isNative && Boolean(onToggleEnabled);
  const canClickEdit = isUserPamu && Boolean(onEdit) && !disabledActions;

  const isNativeDisabled = Boolean(
    isNative &&
      server.nativeImportPreview &&
      !server.nativeImportPreview.nativeEnabled,
  );
  const statusLabel = t(`extensions.mcp.statusLabel.${effectiveStatus}`);
  const statusTooltipLabel = isNative
    ? isNativeDisabled
      ? t("extensions.mcp.nativeDisabledBadge")
      : t("extensions.mcp.nativeReadOnlyStatus")
    : statusLabel;
  const isDisabled = effectiveStatus === "disabled" || isNativeDisabled;
  const summary = formatMcpServerSummary({
    server,
    userConfig,
    statusLabel,
  });
  const nativeDisabledLabel = t("extensions.mcp.nativeDisabledBadge");
  const summaryText = isNativeDisabled
    ? `${summary.text} · ${nativeDisabledLabel}`
    : summary.text;
  const summaryTitle = isNativeDisabled
    ? summary.title
      ? `${summary.title} · ${nativeDisabledLabel}`
      : summaryText
    : summary.title;

  const infoContent = (
    <>
      <span
        title={statusTooltipLabel}
        className={cn(
          "relative inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground",
          isDisabled && "opacity-60",
        )}
      >
        <Plug className="size-4" aria-hidden="true" />
        <span className="absolute -right-1 -bottom-1 flex size-4 items-center justify-center rounded-full bg-card">
          {effectiveStatus === "connecting" ? (
            <LoaderCircle
              aria-hidden="true"
              data-testid={`mcp-status-dot-${server.id}`}
              className="size-3 animate-spin text-info motion-reduce:animate-none"
            />
          ) : (
            <span
              aria-hidden="true"
              data-testid={`mcp-status-dot-${server.id}`}
              className={cn(
                "size-2.5 rounded-full",
                statusDotClass(effectiveStatus),
              )}
            />
          )}
        </span>
      </span>
      <span className="block min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "truncate text-base font-medium",
              isDisabled ? "text-muted-foreground" : "text-foreground",
            )}
          >
            {server.name}
          </span>
          {isUserPamu &&
            userConfig &&
            userConfig.enabled !== server.enabled && (
              <StatusBadge
                tone="info"
                data-testid={`mcp-workspace-override-badge-${server.id}`}
              >
                {t("extensions.mcp.workspaceOverrideBadge")}
              </StatusBadge>
            )}
          {server.conflictState !== "none" && (
            <StatusBadge
              tone={conflictBadgeTone(server.conflictState)}
              data-testid={`mcp-conflict-badge-${server.id}`}
            >
              {t(`extensions.mcp.conflictBadge.${server.conflictState}`)}
            </StatusBadge>
          )}
        </span>

        <span
          title={summaryTitle}
          className={cn(
            "mt-0.5 block truncate text-sm text-subtle-foreground",
            summary.mono && "font-mono",
          )}
        >
          {summaryText}
        </span>
      </span>
    </>
  );

  return (
    <div
      data-testid={`mcp-row-${server.id}`}
      data-mcp-status={effectiveStatus}
      className="flex flex-col gap-2 px-4 py-3 transition-colors hover:bg-hover"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        {canClickEdit && onEdit ? (
          <Pressable
            type="button"
            aria-label={`${server.name} - ${t("extensions.mcp.editServer")}`}
            onClick={() => onEdit(server)}
            className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left"
          >
            {infoContent}
          </Pressable>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-3.5">
            {infoContent}
          </div>
        )}

        <ExternalMcpRowActions
          server={server}
          effectiveStatus={effectiveStatus}
          isProbing={isProbing}
          isSigningIn={isSigningIn}
          disabledActions={disabledActions}
          canProbe={canProbe}
          canToggle={canToggle}
          toolsExpanded={toolsExpanded}
          onToggleTools={() => setToolsExpanded((prev) => !prev)}
          onToggleEnabled={onToggleEnabled}
          onProbe={onProbe}
          onEdit={onEdit}
          onClone={onClone}
          onDelete={onDelete}
          onImport={onImport}
          onOAuthSignIn={onOAuthSignIn}
          onOAuthCancelSignIn={onOAuthCancelSignIn}
          onOAuthSignOut={onOAuthSignOut}
        />
      </div>

      {effectiveStatus === "failed" && server.lastDiagnostic && (
        <div className="pl-12.5">
          <McpFailureDiagnosticPopover
            serverName={server.name}
            diagnostic={server.lastDiagnostic}
            retrying={isProbing}
            onEdit={
              isUserPamu && onEdit && !disabledActions
                ? () => onEdit(server)
                : undefined
            }
            onRetry={
              canProbe && onProbe && !disabledActions
                ? () => onProbe(server)
                : undefined
            }
          />
        </div>
      )}

      {effectiveStatus === "connected" && server.toolCount !== null && (
        <Collapsible open={toolsExpanded}>
          <SmoothCollapsibleContent>
            <McpToolsListPanel serverId={server.id} tools={server.tools} />
          </SmoothCollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}
