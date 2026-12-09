/**
 * Pure presentational sections for `GitPushDialog`: pre-push verification card
 * (remote selector, redacted URL, branch mapping, ahead/behind counts), outgoing commit list
 * with 50-commit truncation notice, default-branch secondary confirmation guard,
 * and structured `GitPushFailureKind` recovery with copyable sanitized details.
 */
import {
  GIT_PUSH_PREVIEW_MAX_COMMITS,
  type GitPushPreview,
} from "@pamu/contracts";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  ChevronDown,
  Copy,
  GitBranch,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuRadioItem,
} from "@/components/Overlays";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import {
  formatPushFailureDetails,
  type GitPushFailureState,
  resolvePushFailureCopyKeys,
} from "./gitPushModel";

// Renders either a multi-remote dropdown selector or static remote name label.
function GitPushRemoteSelector({
  activeRemote,
  availableRemotes,
  disabled,
  onSelectRemote,
}: {
  activeRemote: string;
  availableRemotes: readonly string[];
  disabled: boolean;
  onSelectRemote: (remoteName: string) => void;
}) {
  if (availableRemotes.length <= 1) {
    return (
      <span
        data-testid="git-push-remote-static"
        className="font-mono text-ui-sm font-medium text-foreground"
      >
        {activeRemote}
      </span>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={disabled}
            data-testid="git-push-remote-selector"
            className="font-mono"
          />
        }
      >
        <span>{activeRemote}</span>
        <ChevronDown className="size-3 text-subtle-foreground" />
      </DropdownMenuTrigger>
      <AppDropdownMenuContent align="end" sideOffset={4} className="w-44">
        <DropdownMenuRadioGroup
          value={activeRemote}
          onValueChange={(nextRemote) => {
            if (nextRemote && nextRemote !== activeRemote) {
              onSelectRemote(nextRemote);
            }
          }}
        >
          {availableRemotes.map((remote) => (
            <AppDropdownMenuRadioItem
              key={remote}
              value={remote}
              data-testid={`git-push-remote-option-${remote}`}
              className="font-mono"
            >
              {remote}
            </AppDropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}

// Renders the target remote selector, redacted URL, branch mapping, and ahead/behind counts.
export function GitPushVerificationCard({
  preview,
  selectedRemote,
  disabled,
  onSelectRemote,
}: {
  preview: GitPushPreview;
  selectedRemote: string | null;
  disabled: boolean;
  onSelectRemote: (remoteName: string) => void;
}) {
  const { t } = useTranslation();
  const activeRemote = selectedRemote ?? preview.remoteName ?? "";
  const targetRef =
    activeRemote && preview.targetBranch
      ? `${activeRemote}/${preview.targetBranch}`
      : (preview.upstreamBranch ?? preview.targetBranch ?? "");

  return (
    <div className="divide-y divide-border-subtle rounded-xl border border-border-subtle bg-panel">
      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        <span className="text-ui-sm font-medium text-muted-foreground">
          {t("git.pushRemoteLabel")}
        </span>
        <GitPushRemoteSelector
          activeRemote={activeRemote}
          availableRemotes={preview.availableRemotes}
          disabled={disabled}
          onSelectRemote={onSelectRemote}
        />
      </div>

      {preview.remoteUrl && (
        <div className="flex items-start justify-between gap-3 px-3.5 py-2.5">
          <span className="shrink-0 text-ui-sm font-medium text-muted-foreground">
            {t("git.pushRemoteUrlLabel")}
          </span>
          <span
            data-testid="git-push-remote-url"
            className="min-w-0 break-all text-right font-mono text-ui-xs text-muted-foreground"
          >
            {preview.remoteUrl}
          </span>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
        <span className="text-ui-sm font-medium text-muted-foreground">
          {t("git.pushBranchMappingLabel")}
        </span>
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          <span
            data-testid="git-push-branch-mapping"
            className="inline-flex min-w-0 items-center gap-1.5 font-mono text-ui-sm text-foreground"
          >
            <span className="truncate">{preview.localBranch}</span>
            <ArrowRight className="size-3.5 shrink-0 text-subtle-foreground" />
            <span className="truncate">{targetRef}</span>
          </span>
          {preview.setUpstream && (
            <StatusBadge
              tone="info"
              data-testid="git-push-set-upstream-badge"
              className="font-mono"
            >
              {t("git.pushSetUpstreamBadge")}
            </StatusBadge>
          )}
        </div>
      </div>

      <div className="flex items-center justify-between gap-3 px-3.5 py-2.5">
        <span className="text-ui-sm font-medium text-muted-foreground">
          {t("git.pushAheadBehindLabel")}
        </span>
        <span className="font-mono text-ui-xs tabular-nums text-foreground">
          {t("git.pushAheadBehindValue", {
            ahead: preview.aheadCount,
            behind: preview.behindCount,
          })}
        </span>
      </div>
    </div>
  );
}

// Formats a Unix commit timestamp (seconds or ms) into a compact locale-aware date/time label.
function formatCommitAuthoredAt(
  authoredAt: number,
  locale: string,
): { label: string; iso: string } | null {
  if (!Number.isFinite(authoredAt) || authoredAt <= 0) {
    return null;
  }
  const timestampMs =
    authoredAt >= 1_000_000_000_000 ? authoredAt : authoredAt * 1000;
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const label = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
  return { label, iso: date.toISOString() };
}

// Renders up to `GIT_PUSH_PREVIEW_MAX_COMMITS` outgoing commits awaiting push alongside any cap-truncation note.
export function GitPushCommitsSection({
  preview,
}: {
  preview: GitPushPreview;
}) {
  const { t, i18n } = useTranslation();
  const visibleCommits = preview.commits.slice(0, GIT_PUSH_PREVIEW_MAX_COMMITS);
  const isTruncated =
    preview.commitsTruncated ||
    preview.commits.length > GIT_PUSH_PREVIEW_MAX_COMMITS;

  if (visibleCommits.length === 0) {
    if (!preview.setUpstream && preview.aheadCount === 0) {
      return (
        <StatusAlert
          tone="neutral"
          data-testid="git-push-up-to-date"
          description={t("git.pushUpToDateMessage")}
          className="rounded-xl py-2.5"
        />
      );
    }
    if (preview.setUpstream) {
      return (
        <StatusAlert
          tone="info"
          description={t("git.pushPublishReadyMessage")}
          className="rounded-xl py-2.5"
        />
      );
    }
    return null;
  }

  return (
    <section className="flex flex-col gap-1.5">
      <span className="text-ui-xs font-medium text-muted-foreground">
        {t("git.pushOutgoingCommitsHeading", { count: preview.aheadCount })}
      </span>
      <div
        data-testid="git-push-commits-list"
        className="max-h-40 divide-y divide-border-subtle overflow-y-auto rounded-xl border border-border-subtle bg-card"
      >
        {visibleCommits.map((commit) => {
          const authored = formatCommitAuthoredAt(
            commit.authoredAt,
            i18n.language || "en-US",
          );
          return (
            <div
              key={commit.oid}
              className="flex items-baseline justify-between gap-2.5 px-3 py-2"
            >
              <div className="flex min-w-0 flex-1 items-baseline gap-2">
                <span className="shrink-0 font-mono text-ui-xs tabular-nums text-muted-foreground">
                  {commit.shortOid}
                </span>
                <span className="min-w-0 truncate text-ui-control text-card-foreground">
                  {commit.subject}
                </span>
              </div>
              <div className="flex shrink-0 items-baseline gap-2 text-ui-xs text-subtle-foreground">
                <span className="max-w-28 truncate">{commit.authorName}</span>
                {authored && (
                  <time
                    dateTime={authored.iso}
                    data-testid="git-push-commit-time"
                    className="shrink-0 font-mono tabular-nums"
                  >
                    {authored.label}
                  </time>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {isTruncated && (
        <p
          data-testid="git-push-commits-truncated"
          className="m-0 text-ui-xs text-muted-foreground"
        >
          {t("git.pushCommitsTruncatedNote", {
            shown: visibleCommits.length,
            total: preview.aheadCount,
          })}
        </p>
      )}
    </section>
  );
}

// Renders the mandatory secondary confirmation gate and Create Branch escape hatch for default branches.
export function GitPushDefaultBranchGuard({
  branchName,
  confirmed,
  disabled,
  onConfirmedChange,
  onSwitchToCreateBranch,
}: {
  branchName: string;
  confirmed: boolean;
  disabled: boolean;
  onConfirmedChange: (confirmed: boolean) => void;
  onSwitchToCreateBranch: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      role="alert"
      data-testid="git-push-default-branch-warning"
      className="flex flex-col gap-2.5 rounded-xl border border-warning bg-warning-surface p-3.5 text-warning-surface-foreground"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="text-ui-sm font-medium text-current">
              {t("git.pushDefaultBranchWarningTitle", { branch: branchName })}
            </span>
            <p className="m-0 text-ui-xs text-current">
              {t("git.pushDefaultBranchWarningDescription")}
            </p>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={disabled}
          data-testid="git-push-create-branch-shortcut"
          onClick={onSwitchToCreateBranch}
          className="border-warning bg-card text-foreground"
        >
          <GitBranch />
          <span>{t("git.pushDefaultBranchCreateBranchAction")}</span>
        </Button>
      </div>

      <label
        htmlFor="git-push-confirm-default-branch"
        className={cn(
          "flex items-center gap-2 rounded-lg border border-warning bg-card px-3 py-2 text-ui-sm text-foreground",
          disabled ? "cursor-default opacity-60" : "cursor-pointer",
        )}
      >
        <Checkbox
          id="git-push-confirm-default-branch"
          data-testid="git-push-confirm-default-branch"
          checked={confirmed}
          disabled={disabled}
          onCheckedChange={(checked) => onConfirmedChange(Boolean(checked))}
        />
        <span className="font-medium">
          {t("git.pushDefaultBranchConfirmLabel", { branch: branchName })}
        </span>
      </label>
    </div>
  );
}

// Renders structured push failure recovery guidance with copyable credential-safe details.
export function GitPushFailureSection({
  failure,
}: {
  failure: GitPushFailureState;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const copyKeys = resolvePushFailureCopyKeys(failure.kind);
  const details = useMemo(() => formatPushFailureDetails(failure), [failure]);

  // Clears any pending clipboard-copied indicator timer on unmount.
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Copies sanitized push error diagnostics to the system clipboard when available.
  const handleCopyDetails = () => {
    if (!details || typeof navigator === "undefined") return;
    const writeText = navigator.clipboard?.writeText;
    if (!writeText) return;
    void writeText.call(navigator.clipboard, details).then(
      () => {
        setCopied(true);
        if (typeof window !== "undefined") {
          if (copyTimerRef.current !== null) {
            window.clearTimeout(copyTimerRef.current);
          }
          copyTimerRef.current = window.setTimeout(() => {
            setCopied(false);
            copyTimerRef.current = null;
          }, 1500);
        }
      },
      () => {},
    );
  };

  return (
    <div
      data-testid="git-push-failure"
      data-failure-kind={failure.kind}
      className="flex flex-col gap-2"
    >
      <StatusAlert
        tone="destructive"
        icon={<AlertCircle />}
        title={t(copyKeys.titleKey)}
        description={t(copyKeys.guidanceKey)}
        className="rounded-xl py-2.5"
      />
      {details && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-ui-xs font-medium text-muted-foreground">
              {t("git.pushFailureDetailsLabel")}
              {failure.outputTruncated
                ? ` ${t("git.pushFailureOutputTruncated")}`
                : ""}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="git-push-copy-error"
              onClick={handleCopyDetails}
              className="text-muted-foreground hover:text-foreground"
            >
              {copied ? <Check /> : <Copy />}
              <span>
                {copied
                  ? t("git.pushFailureCopiedDetails")
                  : t("git.pushFailureCopyDetails")}
              </span>
            </Button>
          </div>
          <Textarea
            readOnly
            value={details}
            className="field-sizing-fixed max-h-36 min-h-24 w-full rounded-lg border-input-border bg-input font-mono text-ui-xs whitespace-pre-wrap break-words text-foreground"
          />
        </div>
      )}
    </div>
  );
}
