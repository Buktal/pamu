/**
 * Shared literal command-argument line editor for Generic ACP provider instances.
 * Preserves each argv entry verbatim without shell-splitting and is reused by both
 * `ProviderDriverFields` (edit form) and `AddProviderInstanceDialog` (create modal).
 */

import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FormFieldDescription, FormFieldLabel } from "@/components/FormField";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

// Appends one blank literal argv entry to the end of the argument list.
export function appendLiteralArg(args: readonly string[]): string[] {
  return [...args, ""];
}

// Updates a single literal argv entry verbatim without trimming or shell-splitting.
export function updateLiteralArg(
  args: readonly string[],
  index: number,
  value: string,
): string[] {
  if (index < 0 || index >= args.length) return [...args];
  const next = [...args];
  next[index] = value;
  return next;
}

// Removes one literal argv entry at the given index.
export function removeLiteralArg(
  args: readonly string[],
  index: number,
): string[] {
  return args.filter((_, idx) => idx !== index);
}

// Moves one literal argv entry up (-1) or down (+1) while keeping bounds safe.
export function moveLiteralArg(
  args: readonly string[],
  index: number,
  delta: -1 | 1,
): string[] {
  const target = index + delta;
  if (index < 0 || target < 0 || target >= args.length) return [...args];
  const next = [...args];
  const [moved] = next.splice(index, 1);
  if (moved !== undefined) next.splice(target, 0, moved);
  return next;
}

export interface AcpCommandArgsEditorProps {
  args: readonly string[];
  onChange: (nextArgs: string[]) => void;
  disabled?: boolean;
  framed?: boolean;
  allowReorder?: boolean;
  showHint?: boolean;
  showEmptyHint?: boolean;
  rowIds?: readonly string[];
  onAdd?: () => void;
  onRemove?: (index: number) => void;
  addButtonTestId?: string;
  inputTestIdPrefix?: string;
  className?: string;
}

// Renders a line-by-line literal argv editor with add, verbatim edit, optional reorder, and remove controls.
export function AcpCommandArgsEditor({
  args,
  onChange,
  disabled = false,
  framed = true,
  allowReorder = true,
  showHint = true,
  showEmptyHint = true,
  rowIds: controlledRowIds,
  onAdd,
  onRemove,
  addButtonTestId = "acp-add-arg-button",
  inputTestIdPrefix = "acp-arg-input",
  className,
}: AcpCommandArgsEditorProps) {
  const { t } = useTranslation();
  const nextKeySeq = useRef(args.length);
  const [internalRowIds, setInternalRowIds] = useState<string[]>(() =>
    args.map((_, idx) => `acp-arg-row-${idx}`),
  );
  const activeRowIds = controlledRowIds ?? internalRowIds;

  // Appends a new empty argument row and synchronizes internal row keys when uncontrolled.
  const handleAdd = () => {
    if (onAdd) {
      onAdd();
      return;
    }
    const nextId = `acp-arg-row-${nextKeySeq.current++}`;
    setInternalRowIds((prev) => [...prev, nextId]);
    onChange(appendLiteralArg(args));
  };

  // Removes the argument at the specified index and updates internal row keys when uncontrolled.
  const handleRemove = (index: number) => {
    if (onRemove) {
      onRemove(index);
      return;
    }
    setInternalRowIds((prev) => prev.filter((_, idx) => idx !== index));
    onChange(removeLiteralArg(args, index));
  };

  // Reorders an argument row up or down while keeping row keys paired with their values.
  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= args.length) return;
    if (!controlledRowIds) {
      setInternalRowIds((prev) => {
        const synced =
          prev.length === args.length
            ? [...prev]
            : args.map((_, idx) => `acp-arg-row-${idx}`);
        const [moved] = synced.splice(index, 1);
        if (moved !== undefined) synced.splice(target, 0, moved);
        return synced;
      });
    }
    onChange(moveLiteralArg(args, index, delta));
  };

  return (
    <div
      data-testid="acp-command-args-editor"
      className={cn(
        "flex flex-col",
        framed
          ? "gap-2 rounded-lg border border-border-subtle bg-panel p-3"
          : "gap-1.5",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <FormFieldLabel
            className={framed ? undefined : "text-ui-xs text-muted-foreground"}
          >
            {t("provider.acpArgsLabel")}
          </FormFieldLabel>
          {showHint && (
            <FormFieldDescription className="text-ui-xs">
              {t("provider.acpArgsHint")}
            </FormFieldDescription>
          )}
        </div>
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid={addButtonTestId}
          disabled={disabled}
          onClick={handleAdd}
        >
          <Plus data-icon="inline-start" />
          {t("provider.acpAddArg")}
        </Button>
      </div>

      {args.length === 0 ? (
        showEmptyHint ? (
          <p className="text-ui-xs text-subtle-foreground">
            {t("provider.acpArgsEmpty")}
          </p>
        ) : null
      ) : (
        <div className="flex flex-col gap-1.5">
          {args.map((arg, index) => {
            const rowKey = activeRowIds[index] ?? `acp-arg-fallback-${index}`;
            return (
              <div key={rowKey} className="flex items-center gap-1.5">
                <Input
                  type="text"
                  data-testid={`${inputTestIdPrefix}-${index}`}
                  aria-label={t("provider.acpArgPlaceholder")}
                  placeholder={t("provider.acpArgPlaceholder")}
                  disabled={disabled}
                  value={arg}
                  onChange={(event) =>
                    onChange(updateLiteralArg(args, index, event.target.value))
                  }
                  className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-ui-sm text-foreground placeholder:text-subtle-foreground"
                />
                {allowReorder && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled || index === 0}
                      aria-label={t("provider.moveUp")}
                      onClick={() => handleMove(index, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled || index === args.length - 1}
                      aria-label={t("provider.moveDown")}
                      onClick={() => handleMove(index, 1)}
                    >
                      <ArrowDown />
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={disabled}
                  aria-label={t("provider.removeArg")}
                  onClick={() => handleRemove(index)}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 />
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
