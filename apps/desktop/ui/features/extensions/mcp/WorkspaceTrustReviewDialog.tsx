/**
 * Redacted trust review modal for workspace `.mcp.json` external MCP declarations.
 * Uses a structured `p-0 gap-0` dialog shell with a single scrollable body, hairline-divided
 * review entries directly on `bg-popover`, one recessed `<pre>` preview per entry, and
 * single/batch approve & revoke controls.
 */
import type {
  McpServerState,
  WorkspaceNativeConfigNotice,
} from "@pamu/contracts";
import { AlertTriangle, GitBranch, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogBody,
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Dialog } from "@/components/ui/dialog";
import { localizeBackendNotice } from "@/i18n";
import { isMcpTrustActionRequired } from "./mcpHelpers";

export interface WorkspaceTrustReviewDialogBodyProps {
  servers: readonly McpServerState[];
  isManagedWorktree: boolean;
  nativeConfigNotices: readonly WorkspaceNativeConfigNotice[];
  submitting?: boolean;
  onApproveServer: (server: McpServerState) => void;
  onApproveAll: (servers: readonly McpServerState[]) => void;
  onRevokeServer: (server: McpServerState) => void;
  onRevokeAll: () => void;
  onClose: () => void;
}

export interface WorkspaceTrustReviewDialogProps
  extends WorkspaceTrustReviewDialogBodyProps {
  open: boolean;
}

// Pure presentational review dialog body exported for deterministic unit tests and modal rendering.
export function WorkspaceTrustReviewDialogBody({
  servers,
  isManagedWorktree,
  nativeConfigNotices,
  submitting = false,
  onApproveServer,
  onApproveAll,
  onRevokeServer,
  onRevokeAll,
  onClose,
}: WorkspaceTrustReviewDialogBodyProps) {
  const { t } = useTranslation();
  const approvable = servers.filter(
    (srv) => srv.declarationDigest && isMcpTrustActionRequired(srv),
  );
  const trustedCount = servers.filter(
    (srv) => srv.trustStatus === "trusted",
  ).length;

  return (
    <div
      data-testid="workspace-trust-review-body"
      className="flex min-h-0 flex-1 flex-col"
    >
      <AppDialogHeader className="shrink-0 border-b border-border px-5 pt-4 pb-3.5 pr-12">
        <AppDialogTitle>
          {t("extensions.mcp.reviewDialog.title")}
        </AppDialogTitle>
        <AppDialogDescription>
          {t("extensions.mcp.reviewDialog.description")}
        </AppDialogDescription>
      </AppDialogHeader>

      <AppDialogBody className="flex flex-col gap-4 px-5 py-4">
        {isManagedWorktree && (
          <StatusAlert
            tone="neutral"
            density="compact"
            data-testid="review-worktree-shared-banner"
            icon={<GitBranch />}
            title={t("extensions.mcp.worktreeSharedTrustBanner")}
          />
        )}

        {nativeConfigNotices.length > 0 && (
          <StatusAlert
            tone="warning"
            density="compact"
            data-testid="review-native-config-notices"
            icon={<AlertTriangle />}
            title={t("extensions.mcp.nativeConfigNoticeTitle")}
            description={
              <div className="flex flex-col gap-1">
                <p className="m-0">
                  {t("extensions.mcp.nativeConfigNoticeSubtitle")}
                </p>
                <ul className="flex flex-col gap-1 pl-4">
                  {nativeConfigNotices.map((notice) => (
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

        <div className="flex flex-col divide-y divide-border/50">
          {servers.map((server) => {
            const isStale = server.trustStatus === "stale_digest";
            const isTrusted = server.trustStatus === "trusted";
            return (
              <div
                key={server.id}
                data-testid={`trust-review-item-${server.id}`}
                className="flex flex-col gap-2.5 py-4 first:pt-0 last:pb-0"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-medium text-foreground">
                      {server.name}
                    </span>
                    <span className="text-sm text-subtle-foreground">
                      {t(
                        `extensions.mcp.transportLabel.${server.transportKind}`,
                      )}
                    </span>
                    {isStale && (
                      <StatusBadge
                        tone="warning"
                        data-testid={`trust-review-stale-${server.id}`}
                      >
                        {t("extensions.mcp.staleDigestBadge")}
                      </StatusBadge>
                    )}
                    {isTrusted && (
                      <StatusBadge tone="success" className="gap-1">
                        <ShieldCheck className="size-3" />
                        {t("extensions.mcp.reviewDialog.approvedBadge")}
                      </StatusBadge>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    {!isTrusted && server.declarationDigest && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={submitting}
                        data-testid={`trust-approve-${server.id}`}
                        onClick={() => onApproveServer(server)}
                      >
                        {t("extensions.mcp.reviewDialog.approveSingle")}
                      </Button>
                    )}
                    {isTrusted && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={submitting}
                        data-testid={`trust-revoke-${server.id}`}
                        onClick={() => onRevokeServer(server)}
                      >
                        {t("extensions.mcp.reviewDialog.revokeSingle")}
                      </Button>
                    )}
                  </div>
                </div>

                {isStale && (
                  <p className="m-0 text-sm text-warning-surface-foreground">
                    {t("extensions.mcp.reviewDialog.staleWarning")}
                  </p>
                )}

                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
                  {server.sourcePath && (
                    <span>
                      {t("extensions.mcp.reviewDialog.sourcePathLabel")}:{" "}
                      <code className="font-mono text-xs text-foreground">
                        {server.sourcePath}
                      </code>
                    </span>
                  )}
                  {server.declarationDigest && (
                    <span>
                      {t("extensions.mcp.reviewDialog.digestLabel")}:{" "}
                      <code className="font-mono text-xs text-foreground">
                        {server.declarationDigest.slice(0, 16)}
                      </code>
                    </span>
                  )}
                </div>

                {server.redactedDeclarationJson && (
                  <div className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {t("extensions.mcp.reviewDialog.redactedJsonLabel")}
                    </span>
                    <pre
                      data-testid={`trust-review-json-${server.id}`}
                      className="m-0 max-h-48 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-xl border border-border-subtle bg-surface p-3 font-mono text-xs text-foreground"
                    >
                      {server.redactedDeclarationJson}
                    </pre>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </AppDialogBody>

      <AppDialogFooter
        flush={false}
        className="shrink-0 flex-wrap items-center gap-2 sm:justify-between"
      >
        <div>
          {trustedCount > 0 && (
            <Button
              type="button"
              variant="destructive-outline"
              size="default"
              disabled={submitting}
              data-testid="trust-review-revoke-all"
              onClick={onRevokeAll}
            >
              {t("extensions.mcp.reviewDialog.revokeAll")}
            </Button>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="default"
            disabled={submitting}
            onClick={onClose}
          >
            {t("extensions.mcp.reviewDialog.close")}
          </Button>
          {approvable.length > 0 && (
            <Button
              type="button"
              variant="default"
              size="default"
              disabled={submitting}
              data-testid="trust-review-approve-all"
              onClick={() => onApproveAll(approvable)}
            >
              {t("extensions.mcp.reviewDialog.approveAll", {
                count: approvable.length,
              })}
            </Button>
          )}
        </div>
      </AppDialogFooter>
    </div>
  );
}

// Modal wrapper hosting `WorkspaceTrustReviewDialogBody` inside DESIGN.md AppDialogContent.
export function WorkspaceTrustReviewDialog({
  open,
  onClose,
  ...bodyProps
}: WorkspaceTrustReviewDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !bodyProps.submitting) onClose();
      }}
    >
      <AppDialogContent
        showCloseButton={!bodyProps.submitting}
        className="flex max-h-[85dvh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      >
        <WorkspaceTrustReviewDialogBody {...bodyProps} onClose={onClose} />
      </AppDialogContent>
    </Dialog>
  );
}
