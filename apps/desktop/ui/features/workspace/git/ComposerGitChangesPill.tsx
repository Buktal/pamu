/**
 * Composer-dock Git changes and remote delivery summary pill.
 * Visible whenever the active Git execution root has uncommitted changes, outgoing unpushed commits (`aheadCount > 0`),
 * or a linked open/draft Pull Request. Clicking opens `ComposerGitChangesPopoverBody` or inline branch switching.
 */
import type { GitStatusSnapshot, PullRequestSnapshot } from "@pamu/contracts";
import { cn } from "cn";
import { CloudUpload, FileDiff, GitPullRequest } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable, type PressableProps } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useLayoutStore } from "@/state";
import {
  dispatchOpenPullRequestDialog,
  isOpenPullRequest,
  shouldShowComposerGitPill,
} from "../git-workflow/gitPushModel";
import {
  buildCombinedChangedFiles,
  resolveGitBranchLabel,
} from "../git-workflow/gitWorkflowModel";
import {
  gitWorkflowStore,
  useGitWorkflowStore,
} from "../git-workflow/gitWorkflowStore";
import {
  ComposerGitChangesPopoverBody,
  type ComposerGitChangesPopoverBodyProps,
  ComposerPrStatusIndicators,
} from "./ComposerGitChangesPopoverBody";
import { GitBranchListPanel } from "./GitBranchListPanel";
import { useWorkspaceGitStore, workspaceGitStore } from "./workspaceGitStore";
import { useWriteLeaseBusy } from "./writeLeaseStore";

export {
  ComposerGitChangesPopoverBody,
  type ComposerGitChangesPopoverBodyProps,
};

type PillPopoverView = "summary" | "branches";

export interface ComposerGitChangesPillTriggerProps {
  status: GitStatusSnapshot | null;
  activeBranchPullRequest: PullRequestSnapshot | null;
}

// Renders the inline pill trigger body for dirty files, clean ahead commits, or an active open PR.
function ComposerGitPillTriggerContent({
  isDirty,
  fileCount,
  totalAdditions,
  totalDeletions,
  aheadCount,
  openPr,
  branchDisplay,
}: {
  isDirty: boolean;
  fileCount: number;
  totalAdditions: number;
  totalDeletions: number;
  aheadCount: number;
  openPr: PullRequestSnapshot | null;
  branchDisplay: string;
}) {
  const { t } = useTranslation();

  if (isDirty) {
    return (
      <>
        <FileDiff className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">
          {t("git.composerPillChangedFiles", { count: fileCount })}
        </span>
        <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums">
          <span className="text-git-added">+{totalAdditions}</span>
          <span className="text-git-deleted">-{totalDeletions}</span>
        </span>
        {aheadCount > 0 && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {t("git.composerPillAheadBadge", { count: aheadCount })}
          </span>
        )}
        {openPr && (
          <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground">
            <span>
              {t("git.composerPillPrBadge", { number: openPr.number })}
            </span>
            <ComposerPrStatusIndicators pullRequest={openPr} />
          </span>
        )}
      </>
    );
  }

  if (aheadCount > 0) {
    return (
      <>
        <CloudUpload className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="font-medium">
          {t("git.composerPillCommitsToPush", { count: aheadCount })}
        </span>
        {openPr && (
          <span className="inline-flex items-center gap-1 font-mono text-xs tabular-nums text-muted-foreground">
            <span>
              {t("git.composerPillPrBadge", { number: openPr.number })}
            </span>
            <ComposerPrStatusIndicators pullRequest={openPr} />
          </span>
        )}
      </>
    );
  }

  if (!openPr) return null;

  return (
    <>
      <GitPullRequest className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="font-mono text-sm font-medium">
        {t("git.composerPillPrBadge", { number: openPr.number })}
      </span>
      <ComposerPrStatusIndicators pullRequest={openPr} />
      <span className="max-w-32 truncate font-mono text-xs text-muted-foreground">
        {branchDisplay}
      </span>
    </>
  );
}

// Pure composer-dock trigger button content returning null when hidden (non-Git or clean with 0 ahead & no open PR).
export function ComposerGitChangesPillTrigger({
  status,
  activeBranchPullRequest,
  className,
  ...buttonProps
}: ComposerGitChangesPillTriggerProps & Omit<PressableProps, "children">) {
  const { t } = useTranslation();
  const visible = shouldShowComposerGitPill(status, activeBranchPullRequest);
  const combinedFiles = useMemo(
    () => buildCombinedChangedFiles(status),
    [status],
  );
  const headInfo = useMemo(
    () => resolveGitBranchLabel(status?.summary ?? null),
    [status?.summary],
  );

  if (!visible || !status) {
    return null;
  }

  const fileCount = combinedFiles.length;
  const { totalAdditions, totalDeletions, aheadCount } = status.summary;
  const isDirty = fileCount > 0;
  const openPr = isOpenPullRequest(activeBranchPullRequest)
    ? activeBranchPullRequest
    : null;
  const branchDisplay = headInfo.isDetached
    ? t("git.detachedHeadLabel", { shortOid: headInfo.shortOid ?? "" })
    : headInfo.label || t("git.branchFallbackLabel");

  const ariaLabel = isDirty
    ? t("git.composerPillDirtyAria", {
        count: fileCount,
        additions: totalAdditions,
        deletions: totalDeletions,
      })
    : aheadCount > 0
      ? t("git.composerPillAheadAria", {
          branch: branchDisplay,
          count: aheadCount,
        })
      : openPr
        ? t("git.composerPillPrAria", {
            branch: branchDisplay,
            number: openPr.number,
          })
        : t("git.composerPillCleanAria", { branch: branchDisplay });

  const pillBaseClass =
    "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-[0.5px] border-border bg-input/90 px-3 text-sm text-foreground backdrop-blur-md hover:border-border-hover hover:bg-surface-hover";
  const mergedClassName =
    typeof className === "function"
      ? (state: Parameters<typeof className>[0]) =>
          cn(pillBaseClass, className(state))
      : cn(pillBaseClass, className);

  return (
    <Pressable
      data-testid="composer-git-changes-pill"
      aria-label={ariaLabel}
      className={mergedClassName}
      {...buttonProps}
    >
      <ComposerGitPillTriggerContent
        isDirty={isDirty}
        fileCount={fileCount}
        totalAdditions={totalAdditions}
        totalDeletions={totalDeletions}
        aheadCount={aheadCount}
        openPr={openPr}
        branchDisplay={branchDisplay}
      />
    </Pressable>
  );
}

// Subscribes to modal dialog flags and closes the composer popover whenever a workflow modal opens.
function useClosePopoverOnWorkflowDialog(setOpen: (open: boolean) => void) {
  const createBranchOpen = useGitWorkflowStore(
    (state) => state.createBranchOpen,
  );
  const switchAssistStep = useGitWorkflowStore(
    (state) => state.switchAssistStep,
  );
  const commitDialogOpen = useGitWorkflowStore(
    (state) => state.commitDialogOpen,
  );
  const pushDialogOpen = useGitWorkflowStore((state) => state.pushDialogOpen);

  useEffect(() => {
    if (
      createBranchOpen ||
      switchAssistStep !== null ||
      commitDialogOpen ||
      pushDialogOpen
    ) {
      setOpen(false);
    }
  }, [
    commitDialogOpen,
    createBranchOpen,
    pushDialogOpen,
    setOpen,
    switchAssistStep,
  ]);
}

// Renders the compact composer-dock changes & delivery summary pill and its popover.
export function ComposerGitChangesPill() {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<PillPopoverView>("summary");

  const status = useWorkspaceGitStore((state) => state.status);
  const workspaceId = useWorkspaceGitStore((state) => state.workspaceId);
  const worktreePath = useWorkspaceGitStore((state) => state.worktreePath);
  const writeLeaseBusy = useWriteLeaseBusy();
  const activeBranchPullRequest = useGitWorkflowStore(
    (state) => state.activeBranchPullRequest,
  );

  useClosePopoverOnWorkflowDialog(setOpen);

  // Resets the popover view back to the summary panel whenever it closes.
  useEffect(() => {
    if (!open) setView("summary");
  }, [open]);

  if (!shouldShowComposerGitPill(status, activeBranchPullRequest) || !status) {
    return null;
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <ComposerGitChangesPillTrigger
            status={status}
            activeBranchPullRequest={activeBranchPullRequest}
          />
        }
      />

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="composer-git-changes-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-composer-soft"
      >
        {view === "branches" ? (
          <GitBranchListPanel
            onBack={() => setView("summary")}
            onSelectComplete={() => setOpen(false)}
          />
        ) : (
          <ComposerGitChangesPopoverBody
            status={status}
            activeBranchPullRequest={activeBranchPullRequest}
            writeLeaseBusy={writeLeaseBusy}
            onOpenFileDiff={(path, preferredScope) => {
              setOpen(false);
              useLayoutStore.getState().openSidePaneTab("changes");
              void workspaceGitStore
                .getState()
                .selectChange(path, preferredScope);
            }}
            onViewAllChanges={() => {
              setOpen(false);
              useLayoutStore.getState().openSidePaneTab("changes");
            }}
            onOpenBranchView={() => {
              setView("branches");
              void gitWorkflowStore.getState().loadBranches({ force: true });
            }}
            onOpenCommitDialog={() => {
              setOpen(false);
              gitWorkflowStore.getState().openCommitDialog();
            }}
            onOpenPushDialog={() => {
              setOpen(false);
              void gitWorkflowStore.getState().openPushDialog();
            }}
            onOpenPullRequest={() => {
              setOpen(false);
              dispatchOpenPullRequestDialog({
                workspaceId,
                worktreePath,
                branchName: status.summary.currentBranch,
                preferStatusPopover: isOpenPullRequest(activeBranchPullRequest),
              });
            }}
          />
        )}
      </AppPopoverContent>
    </Popover>
  );
}
