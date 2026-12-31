/**
 * Shared keyboard-accessible inline diff comment trigger button and modal line picker dialog
 * used by `GitDiffViewerPane` and `CheckpointDiffPane`. Populates valid diff sides and line
 * numbers from `extractDiffLineCatalog` and previews selected lines via `extractDiffCodeExcerpt`.
 */
import type { FileDiffMetadata } from "@pierre/diffs";
import { MessageSquarePlus } from "lucide-react";
import {
  type FormEvent,
  type MouseEvent,
  type Ref,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppSelect,
  FormField,
  FormFieldDescription,
  FormFieldError,
  FormFieldLabel,
  useFormFieldA11y,
} from "@/components/FormField";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
  AppTooltipContent,
  ShortcutTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Dialog } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import {
  buildDiffLinePickerCatalog,
  type DiffCommentSide,
  type DiffLinePickerCatalog,
  type DiffLineRange,
  extractDiffCodeExcerpt,
  formatDiffLineRangeLabel,
  formatValidLineRangesSummary,
  getDiffPickerSideLines,
  resolveInitialLinePickerState,
  validateDiffLinePickerInput,
} from "@/lib/diff-comments";
import { extractPathBasename } from "@/lib/executionRoot";
import { formatShortcutLabel, getShortcutSpec } from "@/lib/shortcuts";
import { useSettingsStore } from "@/state";

const MAX_PICKER_PREVIEW_CHARS = 800;

export interface DiffLineCommentTriggerProps {
  onClick: (invoker: HTMLElement | null) => void;
  disabled?: boolean;
  size?: "xs" | "sm";
  testId?: string;
  buttonRef?: Ref<HTMLButtonElement>;
}

export interface DiffLinePickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  filePath: string;
  fileDiffs: readonly FileDiffMetadata[] | null;
  initialRange?: DiffLineRange | null;
  onConfirm: (range: DiffLineRange) => void;
}

// Renders the shared header toolbar button that opens `DiffLinePickerDialog` with a shortcut tooltip.
export function DiffLineCommentTrigger({
  onClick,
  disabled = false,
  size = "sm",
  testId = "diff-add-comment-trigger",
  buttonRef,
}: DiffLineCommentTriggerProps) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const shortcutLabel = formatShortcutLabel(
    getShortcutSpec("add-diff-comment"),
    platform,
  );

  const handleClick = (event: MouseEvent<HTMLButtonElement>) => {
    onClick(event.currentTarget);
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            ref={buttonRef}
            type="button"
            variant="ghost"
            size={size}
            disabled={disabled}
            data-testid={testId}
            aria-label={t("diffComments.addCommentAction")}
            onClick={handleClick}
            className="gap-1.5 text-muted-foreground hover:text-foreground"
          />
        }
      >
        <MessageSquarePlus className="size-3.5" />
        <span>{t("diffComments.addCommentButton")}</span>
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <ShortcutTooltipContent
          label={t("diffComments.addCommentAction")}
          shortcut={shortcutLabel}
          isMac={platform === "macos"}
        />
      </AppTooltipContent>
    </Tooltip>
  );
}

// Connects `AppSelect` to `FormFieldContext` so `<FormFieldLabel htmlFor>` targets the trigger.
function DiffSideSelectControl({
  value,
  onValueChange,
  options,
  ariaLabel,
  disabled,
}: {
  value: DiffCommentSide;
  onValueChange: (side: DiffCommentSide) => void;
  options: readonly { value: DiffCommentSide; label: string; testId: string }[];
  ariaLabel: string;
  disabled: boolean;
}) {
  const fieldA11y = useFormFieldA11y();
  return (
    <AppSelect<DiffCommentSide>
      id={fieldA11y.id}
      value={value}
      onValueChange={onValueChange}
      options={options}
      ariaLabel={ariaLabel}
      disabled={disabled}
      align="start"
      triggerClassName="w-full"
      testId="diff-line-picker-side"
    />
  );
}

// Renders the interactive form body inside `DiffLinePickerDialog` with fresh state per open.
function DiffLinePickerForm({
  filePath,
  fileDiffs,
  catalog,
  initialRange,
  onCancel,
  onSubmitRange,
}: {
  filePath: string;
  fileDiffs: readonly FileDiffMetadata[] | null;
  catalog: DiffLinePickerCatalog;
  initialRange?: DiffLineRange | null;
  onCancel: () => void;
  onSubmitRange: (range: DiffLineRange) => void;
}) {
  const { t } = useTranslation();
  const initial = useMemo(
    () => resolveInitialLinePickerState(catalog, initialRange),
    [catalog, initialRange],
  );
  const [side, setSide] = useState<DiffCommentSide>(initial.side);
  const [startInput, setStartInput] = useState(initial.startInput);
  const [endInput, setEndInput] = useState(initial.endInput);

  const sideLines = getDiffPickerSideLines(catalog, side);
  const firstLine = sideLines[0];
  const lastLine = sideLines[sideLines.length - 1];
  const availableRanges = useMemo(
    () => formatValidLineRangesSummary(sideLines),
    [sideLines],
  );

  const validation = useMemo(
    () =>
      validateDiffLinePickerInput({
        catalog,
        side,
        startInput,
        endInput,
      }),
    [catalog, endInput, side, startInput],
  );

  const previewExcerpt = useMemo(() => {
    if (!validation.ok || !fileDiffs || fileDiffs.length === 0) return null;
    return extractDiffCodeExcerpt(
      fileDiffs,
      validation.range.side,
      validation.range.startLine,
      validation.range.endLine,
      MAX_PICKER_PREVIEW_CHARS,
    );
  }, [fileDiffs, validation]);

  const sideOptions = useMemo(
    () =>
      catalog.availableSides.map((entry) => ({
        value: entry,
        label:
          entry === "deletions"
            ? t("diffComments.sideDeletions")
            : t("diffComments.sideAdditions"),
        testId: `diff-line-picker-side-${entry}`,
      })),
    [catalog.availableSides, t],
  );

  const handleSideChange = (nextSide: DiffCommentSide) => {
    setSide(nextSide);
    const nextLines = getDiffPickerSideLines(catalog, nextSide);
    const nextFirst = nextLines[0] !== undefined ? String(nextLines[0]) : "";
    setStartInput(nextFirst);
    setEndInput(nextFirst);
  };

  const handleStartChange = (nextValue: string) => {
    setStartInput(nextValue);
    if (endInput === startInput) {
      setEndInput(nextValue);
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!validation.ok) return;
    onSubmitRange(validation.range);
  };

  const errorMessage = !validation.ok
    ? validation.errorParams
      ? t(validation.errorKey, validation.errorParams)
      : t(validation.errorKey)
    : null;
  const startError =
    !validation.ok && validation.field === "start" ? errorMessage : null;
  const endError =
    !validation.ok && validation.field === "end" ? errorMessage : null;
  const sideError =
    !validation.ok && validation.field === "side" ? errorMessage : null;
  const fileName = extractPathBasename(filePath);

  return (
    <form
      onSubmit={handleSubmit}
      noValidate
      data-testid="diff-line-picker-form"
      className="flex flex-col gap-4"
    >
      <AppDialogHeader>
        <AppDialogTitle>{t("diffComments.pickerTitle")}</AppDialogTitle>
        <AppDialogDescription>
          {t("diffComments.pickerDescription", { file: fileName })}
        </AppDialogDescription>
      </AppDialogHeader>

      <div className="flex flex-col gap-3">
        <FormField data-invalid={sideError ? "true" : undefined}>
          <FormFieldLabel>{t("diffComments.pickerSideLabel")}</FormFieldLabel>
          <DiffSideSelectControl
            value={side}
            onValueChange={handleSideChange}
            options={sideOptions}
            ariaLabel={t("diffComments.pickerSideLabel")}
            disabled={sideOptions.length <= 1}
          />
          {sideError && <FormFieldError>{sideError}</FormFieldError>}
        </FormField>

        <div className="grid grid-cols-2 gap-3">
          <FormField data-invalid={startError ? "true" : undefined}>
            <FormFieldLabel>
              {t("diffComments.pickerStartLineLabel")}
            </FormFieldLabel>
            <Input
              type="number"
              inputMode="numeric"
              min={firstLine}
              max={lastLine}
              value={startInput}
              data-testid="diff-line-picker-start"
              onChange={(event) => handleStartChange(event.target.value)}
            />
            {availableRanges && (
              <FormFieldDescription className="text-xs">
                {t("diffComments.pickerAvailableLines", {
                  ranges: availableRanges,
                })}
              </FormFieldDescription>
            )}
            {startError && <FormFieldError>{startError}</FormFieldError>}
          </FormField>

          <FormField data-invalid={endError ? "true" : undefined}>
            <FormFieldLabel>
              {t("diffComments.pickerEndLineLabel")}
            </FormFieldLabel>
            <Input
              type="number"
              inputMode="numeric"
              min={firstLine}
              max={lastLine}
              value={endInput}
              placeholder={startInput}
              data-testid="diff-line-picker-end"
              onChange={(event) => setEndInput(event.target.value)}
            />
            <FormFieldDescription className="text-xs">
              {t("diffComments.pickerEndLineHint")}
            </FormFieldDescription>
            {endError && <FormFieldError>{endError}</FormFieldError>}
          </FormField>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>{t("diffComments.pickerPreviewLabel")}</span>
            {validation.ok && (
              <span className="font-mono tabular-nums text-foreground">
                {formatDiffLineRangeLabel(
                  validation.range.side,
                  validation.range.startLine,
                  validation.range.endLine,
                )}
              </span>
            )}
          </div>
          <div
            data-testid="diff-line-picker-preview"
            className="max-h-36 overflow-auto rounded-lg border border-border bg-surface-recessed px-3 py-2 font-mono text-xs text-foreground"
          >
            {previewExcerpt !== null ? (
              <pre className="m-0 whitespace-pre-wrap break-words font-mono">
                {previewExcerpt || " "}
              </pre>
            ) : (
              <p className="m-0 font-sans text-xs text-subtle-foreground">
                {t("diffComments.pickerPreviewEmpty")}
              </p>
            )}
          </div>
        </div>
      </div>

      <AppDialogFooter>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="diff-line-picker-cancel"
          onClick={onCancel}
        >
          {t("diffComments.cancel")}
        </Button>
        <Button
          type="submit"
          variant="default"
          size="sm"
          data-testid="diff-line-picker-confirm"
          disabled={!validation.ok}
        >
          {t("diffComments.pickerConfirm")}
        </Button>
      </AppDialogFooter>
    </form>
  );
}

// Modal dialog allowing keyboard users to select a valid diff side and line range to comment on.
export function DiffLinePickerDialog({
  open,
  onOpenChange,
  filePath,
  fileDiffs,
  initialRange = null,
  onConfirm,
}: DiffLinePickerDialogProps) {
  const confirmedOnCloseRef = useRef(false);
  const catalog = useMemo(
    () => buildDiffLinePickerCatalog(fileDiffs),
    [fileDiffs],
  );

  const handleSubmitRange = (range: DiffLineRange) => {
    confirmedOnCloseRef.current = true;
    onConfirm(range);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <AppDialogContent
        data-testid="diff-line-picker-dialog"
        finalFocus={() => {
          const confirmed = confirmedOnCloseRef.current;
          confirmedOnCloseRef.current = false;
          return !confirmed;
        }}
      >
        {open && (
          <DiffLinePickerForm
            filePath={filePath}
            fileDiffs={fileDiffs}
            catalog={catalog}
            initialRange={initialRange}
            onCancel={() => onOpenChange(false)}
            onSubmitRange={handleSubmitRange}
          />
        )}
      </AppDialogContent>
    </Dialog>
  );
}
