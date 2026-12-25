/**
 * Compact non-blocking composer toolbar icon & lightweight popover summarizing active workspace
 * project rules, skills, external MCP statuses, and pending untrusted extensions.
 * Shares the domain `useWorkspaceExtensions` React Query cache with settings views via
 * `useSafeQueryClient` so standalone composer tests remain self-contained without stale races.
 */
import type {
  McpServerState,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Blocks,
  FileText,
  Info,
  Settings2,
  ShieldAlert,
  ShieldOff,
  Sparkles,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  revokeWorkspaceExtensionTrust,
  setWorkspaceExtensionOverride,
  updateExternalMcpServer,
} from "@/agent/extensions";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useWorkspaceExtensions } from "@/features/extensions/useWorkspaceExtensions";
import { useSafeQueryClient } from "@/lib/queryClient";
import {
  EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
  useNavigationStore,
  WORKSPACE_EXTENSIONS_QUERY_PREFIX,
} from "@/state";
import { useExtensionUnreadStore } from "./extensionUnreadStore";
import {
  computeComposerExtensionIndicator,
  runMcpBusyMutation,
} from "./mcpHelpers";

export interface ComposerExtensionsPopoverBodyProps {
  snapshot: WorkspaceExtensionsSnapshot;
  workspaceId: string | null;
  externalMcpSupported?: boolean;
  dismissedDigest: string | null;
  busy?: boolean;
  onDismissUntrusted: () => void;
  onToggleServer: (server: McpServerState, nextEnabled: boolean) => void;
  onRevokeAllWorkspace: () => void;
  onOpenMcpSettings: () => void;
  onOpenRulesSettings: () => void;
}

export interface ComposerExtensionsButtonProps {
  workspaceId: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  externalMcpSupported?: boolean;
  disabled?: boolean;
}

// Pure presentational popover body summarizing workspace rules, skills, external MCPs, and trust actions.
export function ComposerExtensionsPopoverBody({
  snapshot,
  workspaceId,
  externalMcpSupported,
  dismissedDigest,
  busy = false,
  onDismissUntrusted,
  onToggleServer,
  onRevokeAllWorkspace,
  onOpenMcpSettings,
  onOpenRulesSettings,
}: ComposerExtensionsPopoverBodyProps) {
  const { t } = useTranslation();
  const supportsExternalMcp =
    externalMcpSupported ?? snapshot.providerSupportsExternalMcp;
  const indicator = computeComposerExtensionIndicator(
    snapshot,
    dismissedDigest,
  );
  const hasTrustedWorkspaceMcp = snapshot.mcpServers.some(
    (srv) =>
      srv.source === "workspace_declaration" && srv.trustStatus === "trusted",
  );

  return (
    <div
      data-testid="composer-extensions-popover"
      className="flex flex-col gap-3 p-3.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
        <span className="text-sm font-medium text-foreground">
          {t("extensions.mcp.composer.popoverTitle")}
        </span>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span
            data-testid="composer-ext-rules-count"
            className="inline-flex items-center gap-1"
          >
            <FileText className="size-3" />
            <span>
              {t("extensions.mcp.composer.rulesStat")}{" "}
              {indicator.activeRulesCount}
            </span>
          </span>
          <span
            data-testid="composer-ext-skills-count"
            className="inline-flex items-center gap-1"
          >
            <Sparkles className="size-3" />
            <span>
              {t("extensions.mcp.composer.skillsStat")}{" "}
              {indicator.activeSkillsCount}
            </span>
          </span>
        </div>
      </div>

      {snapshot.untrustedCount > 0 && (
        <div
          data-testid="composer-ext-untrusted-alert"
          className="flex flex-col gap-2 rounded-lg bg-warning-surface p-2.5 text-warning-surface-foreground"
        >
          <div className="flex items-center gap-1.5 font-medium">
            <ShieldAlert className="size-3.5 shrink-0" />
            <span>
              {t("extensions.mcp.composer.untrustedNotice", {
                count: snapshot.untrustedCount,
              })}
            </span>
          </div>
          <div className="flex items-center justify-end gap-1.5">
            {indicator.showUnreadDot && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="composer-ext-dismiss-untrusted"
                onClick={onDismissUntrusted}
                className="h-6 px-2 text-xs"
              >
                {t("extensions.mcp.composer.dismissUntrusted")}
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="composer-ext-review-now"
              onClick={onOpenMcpSettings}
              className="h-6 px-2.5 text-xs"
            >
              {t("extensions.mcp.composer.reviewNow")}
            </Button>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <span className="font-medium text-muted-foreground">
          {t("extensions.mcp.composer.mcpSectionTitle")}
        </span>
        {!supportsExternalMcp && (
          <StatusAlert
            tone="neutral"
            density="compact"
            icon={<Info />}
            title={t("extensions.mcp.composer.externalMcpUnsupportedNotice")}
            data-testid="external-mcp-unsupported-notice"
          />
        )}
        {snapshot.mcpServers.length === 0 ? (
          <p className="py-1 text-subtle-foreground">
            {t("extensions.mcp.composer.mcpEmpty")}
          </p>
        ) : (
          <div className="flex max-h-48 flex-col gap-1 overflow-y-auto">
            {snapshot.mcpServers.map((server) => {
              const canQuickToggle =
                server.source !== "provider_native" &&
                server.status !== "untrusted" &&
                server.trustStatus !== "untrusted" &&
                server.trustStatus !== "stale_digest" &&
                server.trustStatus !== "revoked";
              const dotClass =
                server.status === "connected"
                  ? "bg-success"
                  : server.status === "failed"
                    ? "bg-destructive"
                    : server.status === "untrusted"
                      ? "bg-warning"
                      : "bg-subtle-foreground";

              return (
                <div
                  key={server.id}
                  data-testid={`composer-ext-mcp-${server.id}`}
                  className="flex flex-col gap-1 rounded-lg bg-surface px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={cn("size-2 shrink-0 rounded-full", dotClass)}
                      />
                      <span className="truncate font-medium text-foreground">
                        {server.name}
                      </span>
                      <span className="shrink-0 text-subtle-foreground">
                        {t(`extensions.mcp.statusLabel.${server.status}`)}
                      </span>
                    </div>
                    {canQuickToggle && (
                      <ToggleSwitch
                        checked={server.enabled}
                        disabled={busy}
                        testId={`composer-ext-toggle-${server.id}`}
                        ariaLabel={t("extensions.mcp.toggleAriaLabel", {
                          name: server.name,
                        })}
                        onCheckedChange={(next) => onToggleServer(server, next)}
                      />
                    )}
                  </div>
                  {server.status === "failed" && server.lastDiagnostic && (
                    <p
                      data-testid={`composer-ext-error-${server.id}`}
                      className="truncate text-xs text-destructive"
                    >
                      {server.lastDiagnostic.summary}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1.5 border-t border-border-subtle pt-2.5">
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="composer-ext-open-mcp-settings"
            onClick={onOpenMcpSettings}
            className="h-7 gap-1 px-2 text-xs"
          >
            <Settings2 className="size-3" />
            <span>{t("extensions.mcp.composer.openMcpSettings")}</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            data-testid="composer-ext-open-rules-settings"
            onClick={onOpenRulesSettings}
            className="h-7 px-2 text-xs"
          >
            {t("extensions.mcp.composer.openRulesSettings")}
          </Button>
        </div>

        {workspaceId && hasTrustedWorkspaceMcp && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            data-testid="composer-ext-revoke-all"
            onClick={onRevokeAllWorkspace}
            className="h-7 gap-1 px-2 text-xs text-destructive"
          >
            <ShieldOff className="size-3" />
            <span>{t("extensions.mcp.composer.revokeWorkspaceTrust")}</span>
          </Button>
        )}
      </div>
    </div>
  );
}

// Compact composer toolbar button with unread/error status dot and lightweight extensions popover.
export function ComposerExtensionsButton({
  workspaceId,
  worktreePath = null,
  providerInstanceId = null,
  externalMcpSupported,
  disabled = false,
}: ComposerExtensionsButtonProps) {
  const { t } = useTranslation();
  const queryClient = useSafeQueryClient();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const { snapshot, refresh } = useWorkspaceExtensions({
    workspaceId,
    worktreePath,
    providerInstanceId,
  });

  const scopeKey = workspaceId ?? "user-global";
  const dismissedDigest = useExtensionUnreadStore(
    (state) => state.dismissedDigestByScope[scopeKey] ?? null,
  );
  const dismissUntrustedDigest = useExtensionUnreadStore(
    (state) => state.dismissUntrustedDigest,
  );
  const openExtensionsSettings = useNavigationStore(
    (state) => state.openExtensionsSettings,
  );

  const syncExtensionsCache = async (invalidateUserConfigs = false) => {
    await refresh();
    await queryClient.invalidateQueries({
      queryKey: WORKSPACE_EXTENSIONS_QUERY_PREFIX,
    });
    if (invalidateUserConfigs) {
      await queryClient.invalidateQueries({
        queryKey: EXTERNAL_MCP_USER_CONFIGS_QUERY_KEY,
      });
    }
  };

  const indicator = computeComposerExtensionIndicator(
    snapshot,
    dismissedDigest,
  );

  const ariaLabel = indicator.showUnreadDot
    ? t("extensions.mcp.composer.buttonLabelUntrusted", {
        count: indicator.untrustedCount,
      })
    : indicator.showErrorDot
      ? t("extensions.mcp.composer.buttonLabelFailed", {
          count: indicator.failedMcpCount,
        })
      : t("extensions.mcp.composer.buttonLabel");

  // Runs a composer extension mutation under shared busy state and surfaces toast errors on failure.
  const runBusyMutation = (operation: () => Promise<void>) =>
    runMcpBusyMutation(setBusy, operation);

  const handleToggleServer = (server: McpServerState, nextEnabled: boolean) =>
    runBusyMutation(async () => {
      const isUserServer = server.source === "user_pamu";
      if (isUserServer) {
        await updateExternalMcpServer({ id: server.id, enabled: nextEnabled });
      } else if (server.source === "workspace_declaration" && workspaceId) {
        const itemKey = server.id.startsWith("workspace:")
          ? server.id.slice("workspace:".length)
          : server.name;
        await setWorkspaceExtensionOverride({
          workspaceId,
          extensionKind: "mcp_server",
          itemKey,
          enabled: nextEnabled,
        });
      }
      await syncExtensionsCache(isUserServer);
    });

  const handleRevokeAll = async () => {
    if (!workspaceId) return;
    await runBusyMutation(async () => {
      await revokeWorkspaceExtensionTrust({
        workspaceId,
        extensionKind: "mcp_server",
        itemKey: null,
      });
      await syncExtensionsCache();
    });
  };

  return (
    <Popover
      open={open}
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        if (nextOpen) {
          void refresh().catch(() => {});
        }
      }}
    >
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            disabled={disabled}
            aria-label={ariaLabel}
            title={ariaLabel}
            data-testid="composer-extensions-trigger"
            data-extensions-tone={indicator.tone}
            className={cn(
              "relative inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-hover hover:text-foreground disabled:pointer-events-none disabled:opacity-50",
              indicator.showUnreadDot && "text-warning-surface-foreground",
              !indicator.showUnreadDot &&
                indicator.showErrorDot &&
                "text-destructive",
            )}
          />
        }
      >
        <Blocks className="size-3.5" />
        {indicator.showUnreadDot && (
          <span
            data-testid="composer-extensions-unread-dot"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-warning"
          />
        )}
        {!indicator.showUnreadDot && indicator.showErrorDot && (
          <span
            data-testid="composer-extensions-error-dot"
            className="absolute top-1 right-1 size-1.5 rounded-full bg-destructive"
          />
        )}
      </PopoverTrigger>

      <AppPopoverContent
        align="start"
        side="top"
        sideOffset={8}
        className="w-80 p-0"
      >
        <ComposerExtensionsPopoverBody
          snapshot={snapshot}
          workspaceId={workspaceId}
          externalMcpSupported={externalMcpSupported}
          dismissedDigest={dismissedDigest}
          busy={busy}
          onDismissUntrusted={() =>
            dismissUntrustedDigest(scopeKey, snapshot.untrustedDigest)
          }
          onToggleServer={(srv, next) => void handleToggleServer(srv, next)}
          onRevokeAllWorkspace={() => void handleRevokeAll()}
          onOpenMcpSettings={() => {
            setOpen(false);
            openExtensionsSettings("mcp", workspaceId);
          }}
          onOpenRulesSettings={() => {
            setOpen(false);
            openExtensionsSettings("rules-skills", workspaceId);
          }}
        />
      </AppPopoverContent>
    </Popover>
  );
}
