/**
 * Redacted trust review modal for workspace `.mcp.json` external MCP declarations.
 * Displays source paths, SHA-256 declaration digests, `stale_digest` re-review warnings,
 * backend-redacted JSON previews (keys only — never plaintext values or URL credentials),
 * managed worktree shared-trust context, honest read-only native config risk notices,
 * and single/batch grant & revocation controls.
 */
import type {
  McpServerState,
  WorkspaceNativeConfigNotice,
} from "@pamu/contracts";
import {
  AlertTriangle,
  GitBranch,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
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

export interface WorkspaceTrustReviewDialogBodyProps {
  servers: readonly McpServerState[];
  isManagedWorktree: boolean;
  nativeConfigNotices: readonly WorkspaceNativeConfigNotice[];
  submitting?: boolean;
  omitHeader?: boolean;
  omitFooter?: boolean;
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

// Pure presentational review dialog body exported for deterministic unit tests.
export function WorkspaceTrustReviewDialogBody({
  servers,
  isManagedWorktree,
  nativeConfigNotices,
  submitting = false,
  omitHeader = false,
  omitFooter = false,
  onApproveServer,
  onApproveAll,
  onRevokeServer,
  onRevokeAll,
  onClose,
}: WorkspaceTrustReviewDialogBodyProps) {
  const { t } = useTranslation();
  const approvable = servers.filter(
    (srv) =>
      srv.declarationDigest &&
      (srv.trustStatus === "untrusted" ||
        srv.trustStatus === "stale_digest" ||
        srv.trustStatus === "revoked"),
  );
  const trustedCount = servers.filter(
    (srv) => srv.trustStatus === "trusted",
  ).length;

  return (
    <div
      data-testid="workspace-trust-review-body"
      className="flex flex-col gap-4"
    >
      {!omitHeader && (
        <AppDialogHeader>
          <div className="flex items-start gap-3">
            <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-warning-surface text-warning-surface-foreground">
              <ShieldAlert className="size-4.5" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <AppDialogTitle>
                {t("extensions.mcp.reviewDialog.title")}
              </AppDialogTitle>
              <AppDialogDescription>
                {t("extensions.mcp.reviewDialog.description")}
              </AppDialogDescription>
            </div>
          </div>
        </AppDialogHeader>
      )}

      {isManagedWorktree && (
        <StatusAlert
          tone="info"
          density="compact"
          data-testid="review-worktree-shared-banner"
          icon={<GitBranch />}
          title={t("extensions.mcp.worktreeSharedTrustBanner")}
          className="rounded-xl px-3.5 py-2.5"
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
              <p>{t("extensions.mcp.nativeConfigNoticeSubtitle")}</p>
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
          className="rounded-xl px-3.5 py-2.5"
        />
      )}

      <div className="flex max-h-80 flex-col gap-3 overflow-y-auto pr-0.5 [scrollbar-gutter:stable]">
        {servers.map((server) => {
          const isStale = server.trustStatus === "stale_digest";
          const isTrusted = server.trustStatus === "trusted";
          return (
            <div
              key={server.id}
              data-testid={`trust-review-item-${server.id}`}
              className="flex flex-col gap-2.5 rounded-xl border border-border-subtle bg-surface p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-base font-medium text-foreground">
                    {server.name}
                  </span>
                  <span className="rounded-md bg-panel px-2 py-0.5 text-xs text-muted-foreground">
                    {t(`extensions.mcp.transportLabel.${server.transportKind}`)}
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
                      size="xs"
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
                      size="xs"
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
                <p className="text-xs text-warning-surface-foreground">
                  {t("extensions.mcp.reviewDialog.staleWarning")}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                {server.sourcePath && (
                  <span>
                    {t("extensions.mcp.reviewDialog.sourcePathLabel")}:{" "}
                    <code className="font-mono text-foreground">
                      {server.sourcePath}
                    </code>
                  </span>
                )}
                {server.declarationDigest && (
                  <span>
                    {t("extensions.mcp.reviewDialog.digestLabel")}:{" "}
                    <code className="font-mono text-foreground">
                      {server.declarationDigest.slice(0, 16)}
                    </code>
                  </span>
                )}
              </div>

              {server.redactedDeclarationJson && (
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t("extensions.mcp.reviewDialog.redactedJsonLabel")}
                  </span>
                  <pre
                    data-testid={`trust-review-json-${server.id}`}
                    className="max-h-40 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border-subtle bg-surface p-2.5 font-mono text-xs text-foreground"
                  >
                    {server.redactedDeclarationJson}
                  </pre>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {!omitFooter && (
        <AppDialogFooter className="flex-wrap items-center gap-2 sm:justify-between">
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
      )}
    </div>
  );
}

// Modal wrapper hosting `WorkspaceTrustReviewDialogBody` inside DESIGN.md AppDialogContent.
export function WorkspaceTrustReviewDialog({
  open,
  onClose,
  ...bodyProps
}: WorkspaceTrustReviewDialogProps) {
  const { t } = useTranslation();
  const approvable = bodyProps.servers.filter(
    (srv) =>
      srv.declarationDigest &&
      (srv.trustStatus === "untrusted" ||
        srv.trustStatus === "stale_digest" ||
        srv.trustStatus === "revoked"),
  );
  const trustedCount = bodyProps.servers.filter(
    (srv) => srv.trustStatus === "trusted",
  ).length;

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !bodyProps.submitting) onClose();
      }}
    >
      <AppDialogContent
        showCloseButton={!bodyProps.submitting}
        className="flex max-h-[85dvh] flex-col gap-4 overflow-hidden sm:max-w-2xl"
      >
        <AppDialogHeader>
          <div className="flex items-start gap-3">
            <span className="mt-0.5 inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-warning-surface text-warning-surface-foreground">
              <ShieldAlert className="size-4.5" />
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <AppDialogTitle>
                {t("extensions.mcp.reviewDialog.title")}
              </AppDialogTitle>
              <AppDialogDescription>
                {t("extensions.mcp.reviewDialog.description")}
              </AppDialogDescription>
            </div>
          </div>
        </AppDialogHeader>
        <AppDialogBody>
          <WorkspaceTrustReviewDialogBody
            {...bodyProps}
            omitHeader
            omitFooter
            onClose={onClose}
          />
        </AppDialogBody>
        <AppDialogFooter className="shrink-0 flex-wrap items-center gap-2 sm:justify-between">
          <div>
            {trustedCount > 0 && (
              <Button
                type="button"
                variant="destructive-outline"
                size="default"
                disabled={bodyProps.submitting}
                data-testid="trust-review-revoke-all"
                onClick={bodyProps.onRevokeAll}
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
              disabled={bodyProps.submitting}
              onClick={onClose}
            >
              {t("extensions.mcp.reviewDialog.close")}
            </Button>
            {approvable.length > 0 && (
              <Button
                type="button"
                variant="default"
                size="default"
                disabled={bodyProps.submitting}
                data-testid="trust-review-approve-all"
                onClick={() => bodyProps.onApproveAll(approvable)}
              >
                {t("extensions.mcp.reviewDialog.approveAll", {
                  count: approvable.length,
                })}
              </Button>
            )}
          </div>
        </AppDialogFooter>
      </AppDialogContent>
    </Dialog>
  );
}
