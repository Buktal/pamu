/**
 * Renders one discoverable external native session candidate card inside the Native Session Import wizard.
 * Displays multi-select checkbox, title, short native session ID, workspace path, updated time,
 * already-imported convergence jump badge, and Claude external-lock warning row with inline copy import.
 */

import type { NativeSessionImportCandidate } from "@pamu/contracts";
import {
  AlertTriangle,
  ArrowUpRight,
  Clock,
  CopyPlus,
  FolderOpen,
  MessageSquare,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Checkbox } from "@/components/ui/checkbox";
import { Spinner } from "@/components/ui/spinner";
import { formatRelativeTime, truncatePathMiddle } from "@/features/workspaces";
import { cn } from "@/lib/utils";
import {
  formatShortNativeSessionId,
  getCandidateExternalLockPid,
  isCandidateDirectlySelectable,
  isCandidateExternallyLocked,
  resolveCandidateDisplayTitle,
} from "./sessionImportModel";

export interface NativeSessionCandidateRowProps {
  candidate: NativeSessionImportCandidate;
  selected: boolean;
  locale: string;
  quotaReadOnly: boolean;
  importing: boolean;
  importingCopy: boolean;
  onToggleSelect: (nativeSession: string) => void;
  onJumpExisting: (threadId: string) => void;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
}

// Renders the warning strip and inline copy-import CTA for externally locked native sessions.
function CandidateExternalLockBanner({
  candidate,
  lockPid,
  quotaReadOnly,
  importing,
  importingCopy,
  onImportAsCopy,
}: {
  candidate: NativeSessionImportCandidate;
  lockPid: number | null;
  quotaReadOnly: boolean;
  importing: boolean;
  importingCopy: boolean;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid={`native-session-lock-warning-${candidate.nativeSession}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warning bg-warning-surface px-3 py-2 text-ui-xs text-warning-surface-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        <AlertTriangle className="size-3.5 shrink-0" />
        <span>
          {lockPid !== null
            ? t("sessionImport.externalLockWarning", { pid: lockPid })
            : t("sessionImport.externalLockWarningUnknownPid")}
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="xs"
        disabled={quotaReadOnly || importing}
        data-testid={`native-session-import-copy-${candidate.nativeSession}`}
        onClick={() => onImportAsCopy(candidate)}
        className="shrink-0 gap-1 border-warning bg-card text-foreground"
      >
        {importingCopy ? (
          <Spinner className="size-3" />
        ) : (
          <CopyPlus className="size-3" />
        )}
        <span>
          {importingCopy
            ? t("sessionImport.importingCopyAction")
            : t("sessionImport.importAsCopyAction")}
        </span>
      </Button>
    </div>
  );
}

// Renders one candidate card with selection, already-imported convergence link, and external-lock warning row.
export function NativeSessionCandidateRow({
  candidate,
  selected,
  locale,
  quotaReadOnly,
  importing,
  importingCopy,
  onToggleSelect,
  onJumpExisting,
  onImportAsCopy,
}: NativeSessionCandidateRowProps) {
  const { t } = useTranslation();
  const title = resolveCandidateDisplayTitle(
    candidate,
    t("sessionImport.untitledSession"),
  );
  const shortId = formatShortNativeSessionId(candidate.nativeSession);
  const alreadyImported = candidate.existingThreadId !== null;
  const externallyLocked = isCandidateExternallyLocked(candidate);
  const lockPid = getCandidateExternalLockPid(candidate);
  const selectable = isCandidateDirectlySelectable(candidate) && !quotaReadOnly;

  return (
    <div
      data-testid={`native-session-row-${candidate.nativeSession}`}
      data-selected={selected ? "true" : "false"}
      data-locked={externallyLocked ? "true" : "false"}
      data-already-imported={alreadyImported ? "true" : "false"}
      className={cn(
        "flex flex-col gap-2 rounded-xl border px-3.5 py-3 transition-colors",
        selected
          ? "border-border-hover bg-selected"
          : "border-border-subtle bg-card hover:border-border",
      )}
    >
      <div className="flex items-start gap-3">
        <div className="pt-0.5">
          <Checkbox
            checked={selected}
            disabled={!selectable || importing}
            aria-label={t("sessionImport.checkboxAria", { label: title })}
            data-testid={`native-session-checkbox-${candidate.nativeSession}`}
            onCheckedChange={() => onToggleSelect(candidate.nativeSession)}
          />
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-ui-base font-medium text-foreground">
                {title}
              </span>
              <span
                title={candidate.nativeSession}
                className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-xs text-subtle-foreground"
              >
                {shortId}
              </span>
            </div>

            {candidate.existingThreadId !== null && (
              <Button
                type="button"
                variant="outline"
                size="xs"
                data-testid={`native-session-jump-${candidate.nativeSession}`}
                onClick={() =>
                  candidate.existingThreadId &&
                  onJumpExisting(candidate.existingThreadId)
                }
                className="shrink-0 gap-1 border-success bg-success-surface text-success-surface-foreground hover:bg-success-surface"
              >
                <span>
                  {candidate.existingThreadArchived
                    ? t("sessionImport.alreadyImportedArchivedBadge")
                    : t("sessionImport.alreadyImportedBadge")}
                </span>
                <ArrowUpRight className="size-3 shrink-0" />
              </Button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-xs text-muted-foreground">
            {candidate.workspacePath && (
              <span
                title={candidate.workspacePath}
                className="inline-flex min-w-0 items-center gap-1"
              >
                <FolderOpen className="size-3 shrink-0 text-subtle-foreground" />
                <span className="truncate font-mono">
                  {truncatePathMiddle(candidate.workspacePath, 42)}
                </span>
              </span>
            )}
            {candidate.updatedAt !== null && (
              <span className="inline-flex shrink-0 items-center gap-1">
                <Clock className="size-3 shrink-0 text-subtle-foreground" />
                <span>{formatRelativeTime(candidate.updatedAt, locale)}</span>
              </span>
            )}
            {candidate.messageCount !== null && (
              <span className="inline-flex shrink-0 items-center gap-1">
                <MessageSquare className="size-3 shrink-0 text-subtle-foreground" />
                <span>
                  {t("sessionImport.messageCountBadge", {
                    count: candidate.messageCount,
                  })}
                </span>
              </span>
            )}
            {candidate.modelId && (
              <StatusBadge tone="neutral" className="font-mono">
                {candidate.modelId}
              </StatusBadge>
            )}
          </div>
        </div>
      </div>

      {externallyLocked && !alreadyImported && (
        <CandidateExternalLockBanner
          candidate={candidate}
          lockPid={lockPid}
          quotaReadOnly={quotaReadOnly}
          importing={importing}
          importingCopy={importingCopy}
          onImportAsCopy={onImportAsCopy}
        />
      )}
    </div>
  );
}
