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
import { useTranslation } from "react-i18next";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { cn } from "@/lib/utils";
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
  onModeChange,
}: {
  mode: CheckpointDiffMode;
  onModeChange: (mode: CheckpointDiffMode) => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border-subtle bg-panel px-3 py-2">
      <ToggleGroup
        data-testid="checkpoint-restore-inline-diff-mode"
        value={[mode]}
        onValueChange={(next) => {
          const chosen = next[0];
          if (chosen === "restore_preview" || chosen === "turn") {
            onModeChange(chosen);
          }
        }}
        spacing={0}
        className="rounded-lg border border-border-subtle bg-surface p-0.5"
      >
        <ToggleGroupItem
          value="restore_preview"
          className={cn(
            "h-6 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
            mode === "restore_preview" && "bg-selected text-foreground",
          )}
        >
          {t("checkpoints.restoreDiffModeImpact")}
        </ToggleGroupItem>
        <ToggleGroupItem
          value="turn"
          className={cn(
            "h-6 rounded-md px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
            mode === "turn" && "bg-selected text-foreground",
          )}
        >
          {t("checkpoints.restoreDiffModeTurn")}
        </ToggleGroupItem>
      </ToggleGroup>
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

  return (
    <div
      data-testid="checkpoint-restore-inline-diff"
      className="border-t border-border-subtle bg-background"
    >
      <InlineDiffModeToolbar mode={mode} onModeChange={onModeChange} />
      <CheckpointDiffContent
        fileName={fileName}
        file={file}
        diff={diff}
        loading={loading}
        error={error}
        variant="inline"
        testIdPrefix="checkpoint-restore-inline-diff"
        onRetry={onRetry}
      />
    </div>
  );
}
