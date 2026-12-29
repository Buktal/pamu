/**
 * Renders one discoverable external native session candidate card inside the Native Session Import wizard.
 * Displays multi-select checkbox, title, short native session ID, workspace path, updated time,
 * already-imported convergence jump badge, and Claude external-lock warning row with inline copy import.
 */

import type { NativeSessionImportCandidate } from "@pamu/contracts";
import { cn } from "cn";
import {
  AlertTriangle,
  ArrowUpRight,
  Clock,
  CopyPlus,
  FolderOpen,
  MessageSquare,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { truncatePathMiddle } from "@/lib/executionRoot";
import { formatRelativeTime } from "@/lib/format";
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
  importing,
  importingCopy,
  onImportAsCopy,
}: {
  candidate: NativeSessionImportCandidate;
  lockPid: number | null;
  importing: boolean;
  importingCopy: boolean;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
}) {
  const { t } = useTranslation();

  return (
    <StatusAlert
      tone="warning"
      density="compact"
      data-testid={`native-session-lock-warning-${candidate.nativeSessionId}`}
      icon={<AlertTriangle />}
      description={
        lockPid !== null
          ? t("sessionImport.externalLockWarning", { pid: lockPid })
          : t("sessionImport.externalLockWarningUnknownPid")
      }
      action={
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={importing}
          data-testid={`native-session-import-copy-${candidate.nativeSessionId}`}
          onClick={() => onImportAsCopy(candidate)}
          className="shrink-0 gap-1 border-warning/30 text-foreground"
        >
          {importingCopy ? (
            <AppSpinner className="size-3" />
          ) : (
            <CopyPlus className="size-3" />
          )}
          <span>
            {importingCopy
              ? t("sessionImport.importingCopyAction")
              : t("sessionImport.importAsCopyAction")}
          </span>
        </Button>
      }
      className="items-center px-3 py-2"
    />
  );
}

// Renders one candidate card with selection, already-imported convergence link, and external-lock warning row.
export function NativeSessionCandidateRow({
  candidate,
  selected,
  locale,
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
  const shortId = formatShortNativeSessionId(candidate.nativeSessionId);
  const alreadyImported = candidate.existingThreadId !== null;
  const externallyLocked = isCandidateExternallyLocked(candidate);
  const lockPid = getCandidateExternalLockPid(candidate);
  const selectable = isCandidateDirectlySelectable(candidate);

  const rowSummary = (
    <>
      <div className="flex min-w-0 items-center gap-2">
        <span className="truncate text-base font-medium text-foreground">
          {title}
        </span>
        <span
          title={candidate.nativeSessionId}
          className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 font-mono text-xs text-subtle-foreground"
        >
          {shortId}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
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
          <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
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
    </>
  );

  return (
    <div
      data-testid={`native-session-row-${candidate.nativeSessionId}`}
      data-selected={selected ? "true" : "false"}
      data-locked={externallyLocked ? "true" : "false"}
      data-already-imported={alreadyImported ? "true" : "false"}
      className={cn(
        "flex flex-col gap-2 rounded-lg border px-3.5 py-3 transition-colors",
        selected
          ? "border-border-hover bg-selected"
          : "border-transparent bg-surface-recessed hover:bg-surface-hover",
      )}
    >
      <div className="flex items-start gap-3">
        <div className="pt-0.5">
          <AppCheckbox
            checked={selected}
            disabled={!selectable || importing}
            aria-label={t("sessionImport.checkboxAria", { label: title })}
            data-testid={`native-session-checkbox-${candidate.nativeSessionId}`}
            onCheckedChange={() => onToggleSelect(candidate.nativeSessionId)}
          />
        </div>

        {selectable && !importing ? (
          <Pressable
            type="button"
            aria-label={t("sessionImport.checkboxAria", { label: title })}
            onClick={() => onToggleSelect(candidate.nativeSessionId)}
            className="flex min-w-0 flex-1 flex-col gap-1 rounded-md text-left"
          >
            {rowSummary}
          </Pressable>
        ) : (
          <div className="flex min-w-0 flex-1 flex-col gap-1">{rowSummary}</div>
        )}

        {candidate.existingThreadId !== null && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid={`native-session-jump-${candidate.nativeSessionId}`}
            onClick={() =>
              candidate.existingThreadId &&
              onJumpExisting(candidate.existingThreadId)
            }
            className="shrink-0 gap-1 border-success/30 bg-success-surface text-success-surface-foreground transition-colors hover:border-success/50 hover:bg-success-surface/80"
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

      {externallyLocked && !alreadyImported && (
        <CandidateExternalLockBanner
          candidate={candidate}
          lockPid={lockPid}
          importing={importing}
          importingCopy={importingCopy}
          onImportAsCopy={onImportAsCopy}
        />
      )}
    </div>
  );
}
