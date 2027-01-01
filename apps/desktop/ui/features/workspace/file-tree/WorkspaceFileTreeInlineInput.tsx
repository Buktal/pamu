/**
 * Inline tree row input used for creating new files/folders and renaming existing entries
 * directly inside the virtualized `WorkspaceFileTree`.
 */
import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { isImeComposing } from "@/lib/shortcuts";
import { computeRenameSelectionRange } from "./fileTreeModel";

const INDENT_PX = 14;
const BASE_PADDING_PX = 8;

export interface WorkspaceFileTreeInlineInputProps {
  mode: "create" | "rename";
  entryKind: "file" | "directory";
  level: number;
  translateY: number;
  rowHeight: number;
  initialValue?: string;
  error: string | null;
  submitting: boolean;
  onClearError: () => void;
  onSubmit: (value: string) => Promise<void>;
  onCancel: () => void;
}

// Renders an auto-focused inline text editor aligned with virtualized tree rows.
export function WorkspaceFileTreeInlineInput({
  mode,
  entryKind,
  level,
  translateY,
  rowHeight,
  initialValue = "",
  error,
  submitting,
  onClearError,
  onSubmit,
  onCancel,
}: WorkspaceFileTreeInlineInputProps) {
  const { t } = useTranslation();
  const [value, setValue] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelGuardRef = useRef(false);

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    if (mode === "rename" && initialValue.length > 0) {
      const [start, end] = computeRenameSelectionRange(initialValue, entryKind);
      input.setSelectionRange(start, end);
    }
  }, [entryKind, initialValue, mode]);

  const paddingLeft = BASE_PADDING_PX + Math.max(0, level - 1) * INDENT_PX;
  const previewName =
    value.trim().split("/").pop() ||
    (entryKind === "directory" ? "folder" : "file");
  const placeholder =
    mode === "rename"
      ? t("files.renamePlaceholder")
      : entryKind === "directory"
        ? t("files.newFolderPlaceholder")
        : t("files.newFilePlaceholder");
  const ariaLabel =
    mode === "rename"
      ? t("files.inlineInputAriaRename", { name: initialValue })
      : entryKind === "directory"
        ? t("files.inlineInputAriaNewFolder")
        : t("files.inlineInputAriaNewFile");

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (isImeComposing(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelGuardRef.current = true;
      onCancel();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (!submitting) {
        void onSubmit(value);
      }
    }
  };

  const handleBlur = () => {
    if (cancelGuardRef.current || submitting) return;
    if (
      value.trim().length === 0 ||
      (mode === "rename" && value.trim() === initialValue)
    ) {
      onCancel();
      return;
    }
    if (!error) {
      onCancel();
    }
  };

  return (
    <div
      data-testid={`workspace-file-tree-inline-${mode}`}
      style={{
        minHeight: rowHeight,
        transform: `translateY(${translateY}px)`,
      }}
      className="absolute inset-x-0 top-0 z-20 flex flex-col"
    >
      <div
        className="flex h-7 w-full min-w-0 items-center rounded-md bg-selected/70 pr-1.5"
        style={{ paddingLeft }}
      >
        {entryKind === "directory" ? (
          <span className="mr-1 flex size-4 shrink-0 items-center justify-center text-subtle-foreground">
            <ChevronRight className="size-3.5" />
          </span>
        ) : (
          <span className="mr-1 inline-block size-4 shrink-0" />
        )}

        <WorkspaceFileIcon
          name={previewName}
          kind={entryKind}
          expanded={false}
          className="mr-1.5 size-4 shrink-0"
        />

        <input
          ref={inputRef}
          type="text"
          value={value}
          disabled={submitting}
          placeholder={placeholder}
          aria-label={ariaLabel}
          aria-invalid={error ? true : undefined}
          data-testid="workspace-file-tree-inline-input"
          onChange={(event) => {
            setValue(event.target.value);
            if (error) onClearError();
          }}
          onKeyDown={handleKeyDown}
          onBlur={handleBlur}
          className={cn(
            "h-6 min-w-0 flex-1 rounded-sm border bg-background px-1.5 text-sm text-foreground outline-none transition-colors",
            error
              ? "border-destructive focus-visible:ring-2 focus-visible:ring-destructive/40"
              : "border-ring focus-visible:ring-2 focus-visible:ring-ring/40",
          )}
        />

        {submitting && (
          <AppSpinner className="ml-1.5 size-3 shrink-0 text-muted-foreground" />
        )}
      </div>

      {error && (
        <div
          role="alert"
          data-testid="workspace-file-tree-inline-error"
          style={{ marginLeft: paddingLeft + 20 }}
          className="mt-0.5 mr-1.5 overflow-hidden rounded-sm border border-destructive/50 bg-popover shadow-md"
        >
          <div className="bg-destructive-surface px-2 py-1 text-xs leading-snug text-destructive-surface-foreground">
            {error}
          </div>
        </div>
      )}
    </div>
  );
}
