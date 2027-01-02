/**
 * Inline expandable unified diff inspector rendered beneath one file row inside
 * `CheckpointRestoreDialog`. Supports switching between `restore_preview` (current disk -> pre-turn
 * `before`) and `turn` (`before` -> `after`), delegating diff rendering to `CheckpointDiffContent`.
 */
import type {
  CheckpointDiffMode,
  CheckpointDiffResult,
  CheckpointRestorePreviewFile,
} from "@pamu/contracts";
import { WrapText } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { useSettingsStore } from "@/state";
import { CheckpointDiffContent } from "./CheckpointDiffContent";
import { splitCheckpointPath } from "./checkpointModel";

export interface CheckpointRestoreInlineDiffProps {
  file: CheckpointRestorePreviewFile;
  mode: CheckpointDiffMode;
  diff: CheckpointDiffResult | null;
  loading: boolean;
  error: string | null;
  onModeChange: (mode: CheckpointDiffMode) => void;
  onRetry: () => void;
}

// Renders the mode switcher bar toggling between restore impact (`disk -> before`) and turn changes (`before -> after`).
function InlineDiffModeToolbar({
  mode,
  wrapLines,
  onModeChange,
  onToggleWrapLines,
}: {
  mode: CheckpointDiffMode;
  wrapLines: boolean;
  onModeChange: (mode: CheckpointDiffMode) => void;
  onToggleWrapLines: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-3 py-2">
      <SegmentedControl
        value={mode}
        onValueChange={onModeChange}
        size="xs"
        variant="recessed"
        testId="checkpoint-restore-inline-diff-mode"
        ariaLabel={t("checkpoints.restoreDiffModeAriaLabel")}
        options={[
          {
            value: "restore_preview",
            label: t("checkpoints.restoreDiffModeImpact"),
          },
          {
            value: "turn",
            label: t("checkpoints.restoreDiffModeTurn"),
          },
        ]}
      />
      <Button
        type="button"
        variant={wrapLines ? "secondary" : "ghost"}
        size="xs"
        aria-pressed={wrapLines}
        onClick={onToggleWrapLines}
        className="gap-1"
      >
        <WrapText className="size-3" />
        <span>{t("checkpoints.diffWrapLines")}</span>
      </Button>
    </div>
  );
}

// Expandable inline diff panel embedded directly under a restore preview file row.
export function CheckpointRestoreInlineDiff({
  file,
  mode,
  diff,
  loading,
  error,
  onModeChange,
  onRetry,
}: CheckpointRestoreInlineDiffProps) {
  const { fileName } = splitCheckpointPath(file.path);
  const [wrapLines, setWrapLines] = useState(
    () => useSettingsStore.getState().settings.codeWordWrap,
  );

  return (
    <div
      data-testid="checkpoint-restore-inline-diff"
      className="border-t border-border-subtle"
    >
      <InlineDiffModeToolbar
        mode={mode}
        wrapLines={wrapLines}
        onModeChange={onModeChange}
        onToggleWrapLines={() => setWrapLines((prev) => !prev)}
      />
      <CheckpointDiffContent
        fileName={fileName}
        file={file}
        diff={diff}
        loading={loading}
        error={error}
        wrapLines={wrapLines}
        variant="inline"
        testIdPrefix="checkpoint-restore-inline-diff"
        onRetry={onRetry}
      />
    </div>
  );
}
