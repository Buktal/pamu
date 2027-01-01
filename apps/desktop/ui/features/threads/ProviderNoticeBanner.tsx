/**
 * Dismissible warning banner stack surfacing non-fatal runtime `ProviderNotice`
 * events above the conversation timeline, persisting per-thread dismissals in `useLifecycleStore`.
 */
import type { ProviderNotice } from "@pamu/contracts";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Settings,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { providerNoticeKey } from "@/agent/projection";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
import {
  providerNoticeDismissKey,
  useLifecycleStore,
  useNavigationStore,
} from "@/state";
import { getPermissionModeSpec } from "./composer";

interface ProviderNoticeBannerProps {
  threadId: string;
  notices: readonly ProviderNotice[] | undefined;
}

// Formats a single ProviderNotice variant into localized alert title and body text.
export function formatProviderNotice(
  notice: ProviderNotice,
  t: TFunction,
): { title: string; description: string } {
  switch (notice.kind) {
    case "permission_downgraded":
      return {
        title: t("thread.providerNoticePermissionDowngradedTitle"),
        description: t("thread.providerNoticePermissionDowngradedDescription", {
          requested: t(getPermissionModeSpec(notice.requestedMode).titleKey),
          effective: t(getPermissionModeSpec(notice.effectiveMode).titleKey),
        }),
      };
    case "external_mcp_env_collision":
      return notice.protectedVar
        ? {
            title: t("thread.providerNoticeExternalMcpProtectedEnvTitle"),
            description: t(
              "thread.providerNoticeExternalMcpProtectedEnvDescription",
              {
                serverName: notice.serverName,
                envName: notice.envName,
              },
            ),
          }
        : {
            title: t("thread.providerNoticeExternalMcpEnvCollisionTitle"),
            description: t(
              "thread.providerNoticeExternalMcpEnvCollisionDescription",
              {
                serverName: notice.serverName,
                envName: notice.envName,
              },
            ),
          };
    case "model_catalog_refresh_failed":
      return {
        title: t("thread.providerNoticeModelCatalogRefreshFailedTitle"),
        description: t(
          "thread.providerNoticeModelCatalogRefreshFailedDescription",
          {
            detail: notice.detail,
          },
        ),
      };
    case "external_mcp_registration_failed":
      return {
        title: t("thread.providerNoticeExternalMcpRegistrationFailedTitle"),
        description: t(
          "thread.providerNoticeExternalMcpRegistrationFailedDescription",
          {
            serverName: notice.serverName,
            detail: notice.detail,
          },
        ),
      };
    case "external_mcp_transport_unsupported":
      return {
        title: t("thread.providerNoticeExternalMcpTransportUnsupportedTitle"),
        description: t(
          "thread.providerNoticeExternalMcpTransportUnsupportedDescription",
          {
            serverName: notice.serverName,
            transport: notice.transport.toUpperCase(),
          },
        ),
      };
    case "remote_mcp_isolation_notice":
      return {
        title: t("thread.providerNoticeRemoteMcpIsolationTitle"),
        description:
          notice.unsyncedServers.length > 0
            ? t("thread.providerNoticeRemoteMcpIsolationUnsyncedDescription", {
                serverUrl: notice.serverUrl,
                servers: notice.unsyncedServers.join(", "),
              })
            : t("thread.providerNoticeRemoteMcpIsolationDescription", {
                serverUrl: notice.serverUrl,
              }),
      };
    case "followup_dispatch_failed":
      return {
        title: t("thread.providerNoticeFollowupDispatchFailedTitle"),
        description: t(
          "thread.providerNoticeFollowupDispatchFailedDescription",
          {
            detail: notice.detail,
          },
        ),
      };
  }
}

// Identifies external MCP configuration notices that link directly to Settings -> External MCP.
export function isExternalMcpSettingsNotice(notice: ProviderNotice): boolean {
  return (
    notice.kind === "external_mcp_registration_failed" ||
    notice.kind === "external_mcp_transport_unsupported" ||
    notice.kind === "external_mcp_env_collision"
  );
}

// Opens Settings directly on the External MCP section so users can repair failing server configs.
export function openExternalMcpSettings(): void {
  const nav = useNavigationStore.getState();
  nav.setSettingsSection("extensions-mcp");
  nav.setActiveView("settings");
}

// Filters out notices already dismissed for `threadId` in persisted lifecycle state.
export function filterVisibleProviderNotices(
  threadId: string,
  notices: readonly ProviderNotice[] | undefined,
  dismissedNoticeKeys: Record<string, true>,
): ProviderNotice[] {
  if (!notices || notices.length === 0) return [];
  return notices.filter(
    (notice) =>
      !dismissedNoticeKeys[
        providerNoticeDismissKey(threadId, providerNoticeKey(notice))
      ],
  );
}

// Renders dismissible warning alerts for non-fatal provider notices on the active thread.
export function ProviderNoticeBanner({
  threadId,
  notices,
}: ProviderNoticeBannerProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const dismissedNoticeKeys = useLifecycleStore(
    (state) => state.dismissedProviderNoticeKeys,
  );
  const dismissProviderNotice = useLifecycleStore(
    (state) => state.dismissProviderNotice,
  );

  const visibleNotices = filterVisibleProviderNotices(
    threadId,
    notices,
    dismissedNoticeKeys,
  );
  if (visibleNotices.length === 0) return null;

  const displayedNotices =
    visibleNotices.length > 1 && !expanded
      ? visibleNotices.slice(0, 1)
      : visibleNotices;
  const hiddenCount = visibleNotices.length - displayedNotices.length;

  return (
    <div
      className="flex shrink-0 flex-col px-6 pt-3"
      data-testid="provider-notice-banner"
    >
      <div className="mx-auto flex w-full max-w-4xl flex-col gap-2">
        {displayedNotices.map((notice) => {
          const key = providerNoticeKey(notice);
          const { title, description } = formatProviderNotice(notice, t);
          return (
            <StatusAlert
              key={key}
              tone="warning"
              density="compact"
              icon={<AlertTriangle />}
              title={title}
              description={description}
              data-testid={`provider-notice-${notice.kind}`}
              action={
                <div className="flex shrink-0 items-center gap-2">
                  {isExternalMcpSettingsNotice(notice) && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      data-testid="provider-notice-open-mcp-settings"
                      onClick={openExternalMcpSettings}
                      className="gap-1.5"
                    >
                      <Settings />
                      <span>
                        {t("thread.providerNoticeOpenExternalMcpSettings")}
                      </span>
                    </Button>
                  )}
                  {visibleNotices.length > 1 &&
                    notice === displayedNotices[0] && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        aria-expanded={expanded}
                        onClick={() => setExpanded((prev) => !prev)}
                        className="gap-1 text-warning-surface-foreground"
                      >
                        {expanded ? (
                          <ChevronDown className="size-3" />
                        ) : (
                          <ChevronRight className="size-3" />
                        )}
                        <span className="tabular-nums">
                          {expanded
                            ? t("thread.providerNoticeCollapseAction")
                            : `+${hiddenCount}`}
                        </span>
                      </Button>
                    )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("thread.providerNoticeDismissAction")}
                    onClick={() => dismissProviderNotice(threadId, key)}
                  >
                    <X />
                  </Button>
                </div>
              }
            />
          );
        })}
      </div>
    </div>
  );
}
