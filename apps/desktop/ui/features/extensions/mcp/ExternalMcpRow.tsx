/**
 * Presentational row for one external MCP server in Settings -> Extensions -> External MCP.
 * Displays semantic status dot, source/conflict badges, live tool count, enable/disable toggle,
 * manual Test Connection button, redacted untrusted workspace summary, user CRUD actions, and
 * inline failure reason with structured diagnostic popover.
 */
import type {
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
  Pencil,
  PlugZap,
  ShieldAlert,
  ShieldOff,
  Trash2,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { McpFailureDiagnosticPopover } from "./McpFailureDiagnosticPopover";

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
      className="rounded-lg border border-border-subtle bg-surface p-2.5"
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
        <ul className="flex max-h-56 flex-col gap-1.5 overflow-y-auto pr-1">
          {tools.map((tool) => (
            <li
              key={tool.name}
              data-testid={`mcp-tool-item-${serverId}-${tool.name}`}
              className="flex flex-col gap-0.5 rounded-md border border-border-subtle bg-card px-2.5 py-1.5"
            >
              <span className="font-mono text-xs font-medium text-foreground">
                {tool.name}
              </span>
              {tool.description?.trim() && (
                <p className="text-xs text-muted-foreground">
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
  isProbing?: boolean;
  disabledActions?: boolean;
  onToggleEnabled?: (server: McpServerState, nextEnabled: boolean) => void;
  onProbe?: (server: McpServerState) => void;
  onReview?: (server: McpServerState) => void;
  onRevoke?: (server: McpServerState) => void;
  onEdit?: (server: McpServerState) => void;
  onClone?: (server: McpServerState) => void;
  onDelete?: (server: McpServerState) => void;
  onImport?: (server: McpServerState) => void;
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
    case "untrusted":
      return "bg-warning";
    case "disabled":
    case "disconnected":
      return "bg-subtle-foreground";
  }
}

// Maps conflict governance state to its DESIGN.md pill tone.
function conflictToneClass(conflict: McpConflictState): string {
  switch (conflict) {
    case "overriding_native":
      return "bg-info-surface text-info-surface-foreground";
    case "deduped_identical":
      return "bg-surface text-muted-foreground";
    case "coexists_with_native":
    case "shadowed_by_user":
    case "shadowed_by_pamu":
      return "bg-warning-surface text-warning-surface-foreground";
    case "none":
      return "";
  }
}

// Renders one external MCP server row with strict untrusted detail hiding and action guards.
export function ExternalMcpRow({
  server,
  isProbing = false,
  disabledActions = false,
  onToggleEnabled,
  onProbe,
  onReview,
  onRevoke,
  onEdit,
  onClone,
  onDelete,
  onImport,
}: ExternalMcpRowProps) {
  const { t } = useTranslation();
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const effectiveStatus: McpServerStatus = isProbing
    ? "connecting"
    : server.status;
  const isUntrustedWorkspace =
    server.source === "workspace_declaration" &&
    (server.status === "untrusted" ||
      server.trustStatus === "untrusted" ||
      server.trustStatus === "stale_digest" ||
      server.trustStatus === "revoked");
  const isNative = server.source === "provider_native";
  const isUserPamu = server.source === "user_pamu";
  const isStale = server.trustStatus === "stale_digest";
  const canProbe =
    !isNative &&
    !isUntrustedWorkspace &&
    server.enabled &&
    effectiveStatus !== "disabled" &&
    Boolean(onProbe);
  const canToggle =
    !isNative && !isUntrustedWorkspace && Boolean(onToggleEnabled);

  return (
    <div
      data-testid={`mcp-row-${server.id}`}
      data-mcp-status={effectiveStatus}
      className="flex flex-col gap-2 px-4 py-3.5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-2.5">
          <span
            aria-hidden="true"
            title={t(`extensions.mcp.statusLabel.${effectiveStatus}`)}
            data-testid={`mcp-status-dot-${server.id}`}
            className={cn(
              "mt-1.5 size-2 shrink-0 rounded-full",
              statusDotClass(effectiveStatus),
            )}
          />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate text-base font-medium text-foreground">
                {server.name}
              </span>
              <span className="rounded-md bg-surface px-2 py-0.5 text-xs text-muted-foreground">
                {t(`extensions.mcp.transportLabel.${server.transportKind}`)}
              </span>
              <span className="rounded-md bg-surface px-2 py-0.5 text-xs text-muted-foreground">
                {server.sourceLabel}
              </span>
              {isNative && (
                <span className="rounded-md bg-surface px-2 py-0.5 text-xs font-medium text-subtle-foreground">
                  {t("extensions.mcp.nativeReadonlyBadge")}
                </span>
              )}
              {server.conflictState !== "none" && (
                <span
                  data-testid={`mcp-conflict-badge-${server.id}`}
                  className={cn(
                    "rounded-md px-2 py-0.5 text-xs font-medium",
                    conflictToneClass(server.conflictState),
                  )}
                >
                  {t(`extensions.mcp.conflictBadge.${server.conflictState}`)}
                </span>
              )}
              {isStale && (
                <span
                  data-testid={`mcp-stale-badge-${server.id}`}
                  className="rounded-md bg-warning-surface px-2 py-0.5 text-xs font-medium text-warning-surface-foreground"
                >
                  {t("extensions.mcp.staleDigestBadge")}
                </span>
              )}
              {effectiveStatus === "connected" && server.toolCount !== null && (
                <button
                  type="button"
                  aria-expanded={toolsExpanded}
                  aria-label={t("extensions.mcp.toggleToolsLabel", {
                    name: server.name,
                    count: server.toolCount,
                  })}
                  data-testid={`mcp-tool-count-${server.id}`}
                  onClick={() => setToolsExpanded((prev) => !prev)}
                  className="inline-flex items-center gap-1 rounded-md bg-success-surface px-2 py-0.5 text-xs font-medium text-success-surface-foreground transition-colors hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  {toolsExpanded ? (
                    <ChevronDown className="size-3 shrink-0" />
                  ) : (
                    <ChevronRight className="size-3 shrink-0" />
                  )}
                  <span>
                    {t("extensions.mcp.toolCount", { count: server.toolCount })}
                  </span>
                </button>
              )}
            </div>

            {isUntrustedWorkspace ? (
              <p
                data-testid={`mcp-untrusted-summary-${server.id}`}
                className="text-xs text-warning-surface-foreground"
              >
                {t("extensions.mcp.untrustedHiddenSummary")}
              </p>
            ) : (
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <span>
                  {t(`extensions.mcp.statusLabel.${effectiveStatus}`)}
                </span>
                {server.sourcePath && (
                  <span className="truncate font-mono text-subtle-foreground">
                    {server.sourcePath}
                  </span>
                )}
              </div>
            )}

            {effectiveStatus === "failed" && server.lastDiagnostic && (
              <McpFailureDiagnosticPopover
                serverName={server.name}
                diagnostic={server.lastDiagnostic}
              />
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {isUntrustedWorkspace && onReview && (
            <Button
              type="button"
              size="xs"
              disabled={disabledActions}
              data-testid={`mcp-review-btn-${server.id}`}
              onClick={() => onReview(server)}
              className="gap-1.5"
            >
              <ShieldAlert className="size-3.5" />
              <span>{t("extensions.mcp.reviewAndAuthorize")}</span>
            </Button>
          )}

          {server.source === "workspace_declaration" &&
            server.trustStatus === "trusted" &&
            onRevoke && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={disabledActions}
                data-testid={`mcp-revoke-btn-${server.id}`}
                onClick={() => onRevoke(server)}
                className="gap-1"
              >
                <ShieldOff className="size-3" />
                <span>{t("extensions.mcp.revokeItem")}</span>
              </Button>
            )}

          {canProbe && onProbe && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabledActions || isProbing}
              data-testid={`mcp-probe-btn-${server.id}`}
              onClick={() => onProbe(server)}
              className="gap-1.5"
            >
              <PlugZap className="size-3.5" />
              <span>
                {isProbing
                  ? t("extensions.mcp.testingConnection")
                  : t("extensions.mcp.testConnection")}
              </span>
            </Button>
          )}

          {isNative && server.nativeImportPreview && onImport && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={disabledActions}
              data-testid={`mcp-import-btn-${server.id}`}
              onClick={() => onImport(server)}
              className="gap-1.5"
            >
              <Download className="size-3.5" />
              <span>{t("extensions.mcp.importToPamu")}</span>
            </Button>
          )}

          {isUserPamu && onEdit && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabledActions}
              aria-label={t("extensions.mcp.editServer")}
              data-testid={`mcp-edit-btn-${server.id}`}
              onClick={() => onEdit(server)}
            >
              <Pencil className="size-3.5 text-muted-foreground" />
            </Button>
          )}

          {isUserPamu && onClone && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabledActions}
              aria-label={t("extensions.mcp.cloneServer")}
              data-testid={`mcp-clone-btn-${server.id}`}
              onClick={() => onClone(server)}
            >
              <Copy className="size-3.5 text-muted-foreground" />
            </Button>
          )}

          {isUserPamu && onDelete && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={disabledActions}
              aria-label={t("extensions.mcp.deleteServer")}
              data-testid={`mcp-delete-btn-${server.id}`}
              onClick={() => onDelete(server)}
            >
              <Trash2 className="size-3.5 text-muted-foreground" />
            </Button>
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
            />
          )}
        </div>
      </div>

      {effectiveStatus === "connected" &&
        server.toolCount !== null &&
        toolsExpanded && (
          <McpToolsListPanel serverId={server.id} tools={server.tools} />
        )}
    </div>
  );
}
