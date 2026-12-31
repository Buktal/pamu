/**
 * Renders one discoverable external native session candidate row inside the Native Session Import wizard.
 * Uses a flat hairline-divided layout with multi-select checkbox, clean title, right-aligned timestamp
 * or convergence jump action, quiet middot-separated metadata, and borderless inline external-lock strip.
 */

import type { NativeSessionImportCandidate } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, ArrowUpRight, CopyPlus } from "lucide-react";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppCheckbox } from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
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

// Renders a borderless left-accented inline warning strip with copy-import CTA for externally locked sessions.
function CandidateExternalLockStrip({
  id,
  candidate,
  lockPid,
  importing,
  importingCopy,
  onImportAsCopy,
}: {
  id: string;
  candidate: NativeSessionImportCandidate;
  lockPid: number | null;
  importing: boolean;
  importingCopy: boolean;
  onImportAsCopy: (candidate: NativeSessionImportCandidate) => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      id={id}
      role="note"
      data-testid={`native-session-lock-warning-${candidate.nativeSessionId}`}
      className="ml-7 mt-2 flex flex-wrap items-center justify-between gap-2 rounded-md border-l-2 border-warning bg-warning-surface/50 px-3 py-1.5 text-xs text-warning-surface-foreground"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 leading-snug">
          {lockPid !== null
            ? t("sessionImport.externalLockWarning", { pid: lockPid })
            : t("sessionImport.externalLockWarningUnknownPid")}
        </span>
      </div>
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
    </div>
  );
}

// Renders quiet middot-separated secondary metadata without icon or badge clutter.
function CandidateMetadataLine({
  candidate,
  shortId,
}: {
  candidate: NativeSessionImportCandidate;
  shortId: string;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
      {candidate.workspacePath && (
        <span
          title={candidate.workspacePath}
          className="min-w-0 truncate font-mono"
        >
          {truncatePathMiddle(candidate.workspacePath, 42)}
        </span>
      )}
      {candidate.messageCount !== null && (
        <>
          {candidate.workspacePath && (
            <span aria-hidden="true" className="text-subtle-foreground">
              ·
            </span>
          )}
          <span className="shrink-0 tabular-nums">
            {t("sessionImport.messageCountBadge", {
              count: candidate.messageCount,
            })}
          </span>
        </>
      )}
      {candidate.modelId && (
        <>
          {(candidate.workspacePath || candidate.messageCount !== null) && (
            <span aria-hidden="true" className="text-subtle-foreground">
              ·
            </span>
          )}
          <span className="shrink-0 font-mono text-subtle-foreground">
            {candidate.modelId}
          </span>
        </>
      )}
      {(candidate.workspacePath ||
        candidate.messageCount !== null ||
        candidate.modelId) && (
        <span aria-hidden="true" className="text-subtle-foreground">
          ·
        </span>
      )}
      <span
        title={candidate.nativeSessionId}
        className="shrink-0 font-mono text-subtle-foreground"
      >
        {shortId}
      </span>
    </div>
  );
}

// Renders one flat hairline-divided candidate row with selection, convergence jump, and lock strip.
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
  const checkboxId = useId();
  const lockNoteId = useId();
  const title = resolveCandidateDisplayTitle(
    candidate,
    t("sessionImport.untitledSession"),
  );
  const shortId = formatShortNativeSessionId(candidate.nativeSessionId);
  const alreadyImported = candidate.existingThreadId !== null;
  const externallyLocked = isCandidateExternallyLocked(candidate);
  const lockPid = getCandidateExternalLockPid(candidate);
  const selectable = isCandidateDirectlySelectable(candidate);

  const trailingSlot =
    candidate.existingThreadId !== null ? (
      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid={`native-session-jump-${candidate.nativeSessionId}`}
        onClick={() =>
          candidate.existingThreadId &&
          onJumpExisting(candidate.existingThreadId)
        }
        className="-my-1 shrink-0 gap-1 text-primary-surface-foreground hover:bg-hover"
      >
        <span>
          {candidate.existingThreadArchived
            ? t("sessionImport.alreadyImportedArchivedBadge")
            : t("sessionImport.alreadyImportedBadge")}
        </span>
        <ArrowUpRight className="size-3 shrink-0" />
      </Button>
    ) : candidate.updatedAt !== null ? (
      <span className="shrink-0 text-xs tabular-nums text-subtle-foreground">
        {formatRelativeTime(candidate.updatedAt, locale)}
      </span>
    ) : null;

  return (
    <div
      data-testid={`native-session-row-${candidate.nativeSessionId}`}
      data-selected={selected ? "true" : "false"}
      data-locked={externallyLocked ? "true" : "false"}
      data-already-imported={alreadyImported ? "true" : "false"}
      className={cn(
        "flex flex-col px-4 py-3 transition-colors",
        selected
          ? "bg-selected/70"
          : selectable && !importing
            ? "hover:bg-hover"
            : "bg-transparent",
      )}
    >
      <div className="flex items-start gap-3">
        <div className="pt-0.5">
          <AppCheckbox
            id={checkboxId}
            checked={selected}
            disabled={!selectable || importing}
            aria-label={t("sessionImport.checkboxAria", { label: title })}
            aria-describedby={
              externallyLocked && !alreadyImported ? lockNoteId : undefined
            }
            data-testid={`native-session-checkbox-${candidate.nativeSessionId}`}
            onCheckedChange={() => onToggleSelect(candidate.nativeSessionId)}
          />
        </div>

        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex items-center justify-between gap-3">
            {selectable && !importing ? (
              <label
                htmlFor={checkboxId}
                className="min-w-0 flex-1 cursor-pointer truncate text-left text-sm font-medium text-foreground"
              >
                {title}
              </label>
            ) : (
              <span
                className={cn(
                  "min-w-0 flex-1 truncate text-sm font-medium",
                  alreadyImported ? "text-muted-foreground" : "text-foreground",
                )}
              >
                {title}
              </span>
            )}
            {trailingSlot}
          </div>

          <CandidateMetadataLine candidate={candidate} shortId={shortId} />
        </div>
      </div>

      {externallyLocked && !alreadyImported && (
        <CandidateExternalLockStrip
          id={lockNoteId}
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
