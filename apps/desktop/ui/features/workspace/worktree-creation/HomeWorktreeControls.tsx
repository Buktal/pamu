/**
 * Home composer top-bar Worktree controls:
 * - `HomeWorktreeToggle`: h-7 right-aligned checkbox pill visible only on available local Git repos.
 * - `HomeWorktreePicker`: in-place replacement for `GitBranchSwitcher` when Worktree mode is active,
 *   switching cleanly between New Worktree (HEAD/local/remote start ref + optional custom branch)
 *   and Reuse Existing managed Worktree without shifting top-bar geometry.
 */

import type {
  ManagedWorktreeInfo,
  WorktreeStartRefsResult,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  ChevronDown,
  FolderGit2,
  GitBranch,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppCheckbox,
  AppInputGroup,
  AppInputGroupInput,
  FormFieldLabel,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { formatWorktreeLabel } from "@/features/workspace/worktreeShared";
import {
  createImeCompositionGuard,
  handleImeSafeSearchEscape,
} from "@/lib/ime";
import { isImeComposing } from "@/lib/shortcuts";
import { useHomeWorktreeOptions } from "./useHomeWorktreeOptions";
import {
  type HomeWorktreeSelection,
  MAX_WORKTREE_BRANCH_NAME_CHARS,
  validateWorktreeCustomBranchName,
} from "./worktreeCreationModel";

const MAX_LISTED_REFS = 30;
type EnabledWorktreeSelection = Extract<
  HomeWorktreeSelection,
  { enabled: true }
>;

export interface HomeWorktreeToggleProps {
  checked: boolean;
  disabled?: boolean;
  onCheckedChange: (checked: boolean) => void;
  className?: string;
}

// Renders the h-7 right-aligned Worktree toggle pill in the home composer header.
export function HomeWorktreeToggle({
  checked,
  disabled = false,
  onCheckedChange,
  className,
}: HomeWorktreeToggleProps) {
  const { t } = useTranslation();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <label
            htmlFor="home-worktree-toggle-checkbox"
            className={cn(
              "inline-flex h-7 shrink-0 cursor-pointer select-none items-center gap-2 rounded-lg px-3 text-base text-muted-foreground transition-colors hover:bg-hover hover:text-foreground",
              checked && "text-foreground",
              disabled && "cursor-not-allowed opacity-50 hover:bg-transparent",
              className,
            )}
          >
            <AppCheckbox
              id="home-worktree-toggle-checkbox"
              data-testid="home-worktree-toggle"
              checked={checked}
              disabled={disabled}
              onCheckedChange={(value) => onCheckedChange(Boolean(value))}
            />
            <span>{t("worktreeFlow.toggleLabel")}</span>
          </label>
        }
      />
      <AppTooltipContent side="top">
        <span className="text-sm">{t("worktreeFlow.toggleTooltip")}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

export interface HomeWorktreePickerPanelProps {
  selection: EnabledWorktreeSelection;
  currentBranchLabel: string;
  startRefs: WorktreeStartRefsResult | null;
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  loading: boolean;
  loadError?: string | null;
  onRetryLoad?: () => void;
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  onClose: () => void;
}

// Renders the New / Reuse mode switcher header using the shared SegmentedControl primitive.
function WorktreeModeTabs({
  mode,
  reusableWorktrees,
  onChangeSelection,
}: {
  mode: EnabledWorktreeSelection["mode"];
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="border-b border-border-subtle p-1.5">
      <SegmentedControl
        value={mode}
        ariaLabel={t("worktreeFlow.pickerAria")}
        size="sm"
        fullWidth
        options={[
          {
            value: "new",
            label: t("worktreeFlow.modeNew"),
            testId: "worktree-mode-new",
          },
          {
            value: "existing",
            label:
              reusableWorktrees.length > 0
                ? t("worktreeFlow.modeExistingCount", {
                    count: reusableWorktrees.length,
                  })
                : t("worktreeFlow.modeExisting"),
            testId: "worktree-mode-existing",
          },
        ]}
        onValueChange={(nextMode) => {
          if (nextMode === mode) return;
          if (nextMode === "new") {
            onChangeSelection({
              enabled: true,
              mode: "new",
              startRef: null,
              branchName: "",
            });
          } else {
            onChangeSelection({
              enabled: true,
              mode: "existing",
              worktreePath: reusableWorktrees[0]?.path ?? null,
            });
          }
        }}
      />
    </div>
  );
}

// Resolves the i18n key for a custom branch validation error, or null when valid.
function resolveCustomBranchErrorKey(
  selection: EnabledWorktreeSelection,
):
  | "worktreeFlow.customBranchReserved"
  | "worktreeFlow.customBranchTooLong"
  | "worktreeFlow.customBranchInvalidChars"
  | null {
  if (selection.mode !== "new") return null;
  const validation = validateWorktreeCustomBranchName(selection.branchName);
  if (validation.ok) return null;
  if (validation.reason === "reserved") {
    return "worktreeFlow.customBranchReserved";
  }
  if (validation.reason === "too_long") {
    return "worktreeFlow.customBranchTooLong";
  }
  return "worktreeFlow.customBranchInvalidChars";
}

// Renders the popover body allowing users to configure New Worktree or select an existing managed Worktree.
export function HomeWorktreePickerPanel({
  selection,
  currentBranchLabel,
  startRefs,
  reusableWorktrees,
  loading,
  loadError = null,
  onRetryLoad,
  onChangeSelection,
  onClose,
}: HomeWorktreePickerPanelProps) {
  const { t } = useTranslation();
  const headRefLabel = startRefs?.head
    ? (startRefs.head.branch ??
      t("worktreeFlow.detachedHeadRef", { oid: startRefs.head.shortOid }))
    : currentBranchLabel;
  const branchErrorKey = resolveCustomBranchErrorKey(selection);
  const branchErrorText = branchErrorKey ? t(branchErrorKey) : null;

  return (
    <div className="flex flex-col">
      <WorktreeModeTabs
        mode={selection.mode}
        reusableWorktrees={reusableWorktrees}
        onChangeSelection={onChangeSelection}
      />

      {!loading && loadError && (
        <StatusAlert
          tone="destructive"
          density="compact"
          data-testid="worktree-options-load-error"
          description={
            <span className="min-w-0 whitespace-pre-wrap wrap-break-word">
              {loadError}
            </span>
          }
          action={
            onRetryLoad ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                onClick={onRetryLoad}
              >
                {t("worktreeFlow.retryLoadOptions")}
              </Button>
            ) : undefined
          }
          className="mx-2 mt-2"
        />
      )}

      {loading ? (
        <div className="flex items-center justify-center gap-2 px-3 py-6 text-sm text-muted-foreground">
          <AppSpinner className="size-3.5" />
          <span>{t("worktreeFlow.loadingOptions")}</span>
        </div>
      ) : selection.mode === "new" ? (
        <NewWorktreeSection
          selection={selection}
          headRefLabel={headRefLabel}
          startRefs={startRefs}
          branchErrorText={branchErrorText}
          onChangeSelection={onChangeSelection}
          onClose={onClose}
        />
      ) : (
        <ExistingWorktreeSection
          selection={selection}
          reusableWorktrees={reusableWorktrees}
          onChangeSelection={onChangeSelection}
          onClose={onClose}
        />
      )}
    </div>
  );
}

// Renders a titled group of selectable branch options inside the start-ref list.
function StartRefBranchGroup({
  heading,
  keyPrefix,
  branches,
  selectedRef,
  onSelect,
}: {
  heading: string;
  keyPrefix: string;
  branches: readonly string[];
  selectedRef: string | null;
  onSelect: (branch: string) => void;
}) {
  if (branches.length === 0) return null;
  return (
    <>
      <div className="mt-1.5 border-t border-border-subtle px-2 pt-2 pb-1 text-xs font-medium text-subtle-foreground">
        {heading}
      </div>
      {branches.map((branch) => (
        <StartRefOptionRow
          key={`${keyPrefix}:${branch}`}
          label={branch}
          mono
          selected={selectedRef === branch}
          onSelect={() => onSelect(branch)}
        />
      ))}
    </>
  );
}

// Renders the optional custom branch name input and validation feedback in New Worktree mode.
function CustomBranchInputFooter({
  branchName,
  branchErrorText,
  onChangeBranchName,
}: {
  branchName: string;
  branchErrorText: string | null;
  onChangeBranchName: (value: string) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1.5 border-t border-border-subtle px-3 py-2.5">
      <FormFieldLabel
        htmlFor="worktree-custom-branch-input"
        className="text-xs font-medium text-muted-foreground"
      >
        {t("worktreeFlow.customBranchLabel")}
      </FormFieldLabel>
      <Input
        id="worktree-custom-branch-input"
        data-testid="worktree-custom-branch-input"
        type="text"
        value={branchName}
        maxLength={MAX_WORKTREE_BRANCH_NAME_CHARS + 16}
        placeholder={t("worktreeFlow.customBranchPlaceholder")}
        aria-invalid={branchErrorText !== null}
        onChange={(event) => onChangeBranchName(event.target.value)}
        className={cn(
          "h-7 w-full min-w-0 rounded-md border bg-input px-2 font-mono text-sm text-foreground placeholder:text-subtle-foreground md:text-sm focus-visible:ring-1",
          branchErrorText
            ? "border-destructive focus-visible:ring-destructive"
            : "border-input-border focus-visible:border-ring focus-visible:ring-ring",
        )}
      />
      {branchErrorText && (
        <span
          data-testid="worktree-custom-branch-error"
          className="text-xs text-destructive-surface-foreground"
        >
          {branchErrorText}
        </span>
      )}
      <p className="text-xs leading-relaxed text-subtle-foreground">
        {t("worktreeFlow.newWorktreeNote")}
      </p>
    </div>
  );
}

// Renders the start-ref list, optional custom branch input, and explanatory note for New Worktree mode.
function NewWorktreeSection({
  selection,
  headRefLabel,
  startRefs,
  branchErrorText,
  onChangeSelection,
  onClose,
}: {
  selection: Extract<EnabledWorktreeSelection, { mode: "new" }>;
  headRefLabel: string;
  startRefs: WorktreeStartRefsResult | null;
  branchErrorText: string | null;
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const [branchFilter, setBranchFilter] = useState("");
  const imeGuardRef = useRef(createImeCompositionGuard());
  const listRef = useRef<HTMLDivElement | null>(null);
  const needle = branchFilter.trim().toLowerCase();
  const localBranches = useMemo(
    () =>
      (startRefs?.localBranches ?? [])
        .filter((branch) => !needle || branch.toLowerCase().includes(needle))
        .slice(0, MAX_LISTED_REFS),
    [needle, startRefs?.localBranches],
  );
  const remoteBranches = useMemo(
    () =>
      (startRefs?.remoteBranches ?? [])
        .filter((branch) => !needle || branch.toLowerCase().includes(needle))
        .slice(0, MAX_LISTED_REFS),
    [needle, startRefs?.remoteBranches],
  );
  const selectStartRef = (startRef: string | null) => {
    onChangeSelection({ ...selection, startRef });
    onClose();
  };
  const hasAnyMatches =
    !needle || localBranches.length > 0 || remoteBranches.length > 0;

  return (
    <div className="flex flex-col">
      <div className="border-b border-border-subtle px-2 py-1.5">
        <AppInputGroup className="h-7 rounded-md">
          <InputGroupAddon align="inline-start">
            <Search
              aria-hidden="true"
              className="size-3.5 text-subtle-foreground"
            />
          </InputGroupAddon>
          <AppInputGroupInput
            type="text"
            value={branchFilter}
            data-testid="worktree-start-ref-filter"
            aria-label={t("worktreeFlow.branchFilterPlaceholder")}
            placeholder={t("worktreeFlow.branchFilterPlaceholder")}
            onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onChange={(event) => setBranchFilter(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" || event.key === "Process") {
                handleImeSafeSearchEscape(
                  event,
                  branchFilter,
                  () => setBranchFilter(""),
                  imeGuardRef.current,
                );
                return;
              }
              if (
                isImeComposing(event.nativeEvent) ||
                imeGuardRef.current.isComposingOrRecentlyEnded()
              ) {
                return;
              }
              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                const buttons = Array.from(
                  listRef.current?.querySelectorAll<HTMLButtonElement>(
                    "button",
                  ) ?? [],
                );
                if (buttons.length === 0) return;
                event.preventDefault();
                const target =
                  event.key === "ArrowDown"
                    ? buttons[0]
                    : buttons[buttons.length - 1];
                target?.focus();
                target?.scrollIntoView({ block: "nearest" });
              }
            }}
            className="text-sm"
          />
          {branchFilter.length > 0 && (
            <InputGroupAddon align="inline-end">
              <InputGroupButton
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("worktreeFlow.branchFilterClear")}
                onClick={() => setBranchFilter("")}
                className="size-6 text-muted-foreground hover:bg-surface-hover hover:text-foreground"
              >
                <X className="size-3.5" />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </AppInputGroup>
      </div>

      <div ref={listRef} className="max-h-56 overflow-y-auto p-1.5">
        <div className="px-2 py-1 text-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.startRefHeading")}
        </div>
        {!needle && (
          <StartRefOptionRow
            label={t("worktreeFlow.currentHeadOption", { ref: headRefLabel })}
            selected={selection.startRef === null}
            onSelect={() => selectStartRef(null)}
          />
        )}
        <StartRefBranchGroup
          heading={t("worktreeFlow.localBranchesHeading")}
          keyPrefix="local"
          branches={localBranches}
          selectedRef={selection.startRef}
          onSelect={selectStartRef}
        />
        <StartRefBranchGroup
          heading={t("worktreeFlow.remoteBranchesHeading")}
          keyPrefix="remote"
          branches={remoteBranches}
          selectedRef={selection.startRef}
          onSelect={selectStartRef}
        />
        {!hasAnyMatches && (
          <div className="px-2 py-3 text-center text-sm text-muted-foreground">
            {t("worktreeFlow.branchFilterEmpty", {
              query: branchFilter.trim(),
            })}
          </div>
        )}
      </div>

      <CustomBranchInputFooter
        branchName={selection.branchName}
        branchErrorText={branchErrorText}
        onChangeBranchName={(branchName) =>
          onChangeSelection({ ...selection, branchName })
        }
      />
    </div>
  );
}

// Renders one selectable start-ref option inside the New Worktree list.
function StartRefOptionRow({
  label,
  mono = false,
  selected,
  onSelect,
}: {
  label: string;
  mono?: boolean;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <Pressable
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm transition-colors hover:bg-surface-hover",
        selected ? "bg-selected text-foreground" : "text-popover-foreground",
      )}
    >
      <span
        title={label}
        className={cn("min-w-0 truncate", mono && "font-mono text-sm")}
      >
        {label}
      </span>
      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
    </Pressable>
  );
}

// Renders one selectable reusable managed worktree row inside Existing Worktree mode.
function ExistingWorktreeOptionRow({
  item,
  selected,
  onSelect,
}: {
  item: ManagedWorktreeInfo;
  selected: boolean;
  onSelect: () => void;
}) {
  const { t } = useTranslation();
  const shortLabel = formatWorktreeLabel(item.path) ?? item.repoName;
  return (
    <Pressable
      type="button"
      onClick={onSelect}
      className={cn(
        "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-surface-hover",
        selected ? "bg-selected text-foreground" : "text-popover-foreground",
      )}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-w-0 items-center gap-1.5">
          <GitBranch className="size-3 shrink-0 text-subtle-foreground" />
          <span
            title={item.branch ?? shortLabel}
            className="truncate font-mono text-sm font-medium"
          >
            {item.branch ?? shortLabel}
          </span>
        </div>
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="truncate font-mono">{shortLabel}</span>
          {item.dirty?.isDirty && (
            <span className="shrink-0 font-mono text-git-modified">
              {t("worktreeFlow.existingDirtyBadge", {
                count: item.dirty.totalCount,
              })}
            </span>
          )}
        </div>
      </div>
      {selected && <Check className="size-3.5 shrink-0 text-foreground" />}
    </Pressable>
  );
}

// Renders the list of reusable managed worktrees or a guided empty state for Reuse Existing mode.
function ExistingWorktreeSection({
  selection,
  reusableWorktrees,
  onChangeSelection,
  onClose,
}: {
  selection: Extract<EnabledWorktreeSelection, { mode: "existing" }>;
  reusableWorktrees: readonly ManagedWorktreeInfo[];
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();

  if (reusableWorktrees.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2.5 px-4 py-6 text-center">
        <FolderGit2 className="size-5 text-subtle-foreground" />
        <p className="text-sm text-muted-foreground">
          {t("worktreeFlow.existingEmptyTitle")}
        </p>
        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            onChangeSelection({
              enabled: true,
              mode: "new",
              startRef: null,
              branchName: "",
            })
          }
          className="gap-1.5"
        >
          <Plus />
          <span>{t("worktreeFlow.existingEmptyAction")}</span>
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col">
      <div className="max-h-60 overflow-y-auto p-1.5">
        <div className="px-2 py-1 text-xs font-medium text-subtle-foreground">
          {t("worktreeFlow.existingWorktreesHeading")}
        </div>
        {reusableWorktrees.map((item) => (
          <ExistingWorktreeOptionRow
            key={item.path}
            item={item}
            selected={selection.worktreePath === item.path}
            onSelect={() => {
              onChangeSelection({
                enabled: true,
                mode: "existing",
                worktreePath: item.path,
              });
              onClose();
            }}
          />
        ))}
      </div>

      <div className="border-t border-border-subtle px-3 py-2">
        <p className="text-xs leading-relaxed text-subtle-foreground">
          {t("worktreeFlow.existingWorktreeNote")}
        </p>
      </div>
    </div>
  );
}

export interface HomeWorktreePickerProps {
  workspaceId: string;
  currentBranchLabel: string;
  selection: EnabledWorktreeSelection;
  disabled?: boolean;
  side?: "top" | "bottom";
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  className?: string;
}

// Renders the in-place Home composer Worktree selector popover trigger, matching GitBranchSwitcher's h-7 geometry.
export function HomeWorktreePicker({
  workspaceId,
  currentBranchLabel,
  selection,
  disabled = false,
  side = "top",
  onChangeSelection,
  className,
}: HomeWorktreePickerProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const { loading, startRefs, reusableWorktrees, loadError, retry } =
    useHomeWorktreeOptions(workspaceId, open || selection.mode === "existing");

  const triggerLabel = useMemo(() => {
    if (selection.mode === "existing") {
      if (!selection.worktreePath) {
        return t("worktreeFlow.existingSelectPlaceholder");
      }
      const matched = reusableWorktrees.find(
        (item) => item.path === selection.worktreePath,
      );
      return (
        matched?.branch ??
        formatWorktreeLabel(selection.worktreePath) ??
        t("worktreeFlow.existingSelectPlaceholder")
      );
    }
    return selection.startRef ?? currentBranchLabel;
  }, [currentBranchLabel, reusableWorktrees, selection, t]);

  const branchInvalid =
    selection.mode === "new" &&
    !validateWorktreeCustomBranchName(selection.branchName).ok;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="home-worktree-picker"
            disabled={disabled}
            aria-label={t("worktreeFlow.pickerAria")}
            className={cn(
              "inline-flex h-7 max-w-52 min-w-0 cursor-pointer items-center gap-1.5 rounded-lg pr-2 pl-3 text-base text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-60",
              branchInvalid && "text-destructive-surface-foreground",
              className,
            )}
          />
        }
      >
        {selection.mode === "existing" ? (
          <FolderGit2 className="size-4 shrink-0 text-subtle-foreground" />
        ) : (
          <GitBranch className="size-4 shrink-0 text-subtle-foreground" />
        )}
        <span className="min-w-0 truncate font-mono">{triggerLabel}</span>
        <ChevronDown className="size-3.5 shrink-0 text-subtle-foreground" />
      </PopoverTrigger>

      <AppPopoverContent
        side={side}
        align="start"
        sideOffset={6}
        data-testid="home-worktree-picker-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 p-0 shadow-md"
      >
        <HomeWorktreePickerPanel
          selection={selection}
          currentBranchLabel={currentBranchLabel}
          startRefs={startRefs}
          reusableWorktrees={reusableWorktrees}
          loading={loading}
          loadError={loadError}
          onRetryLoad={retry}
          onChangeSelection={onChangeSelection}
          onClose={() => setOpen(false)}
        />
      </AppPopoverContent>
    </Popover>
  );
}
