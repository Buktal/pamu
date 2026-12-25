/**
 * Shared literal command-argument line editor preserving each argv entry verbatim without shell-splitting.
 * Reused across Generic ACP provider configuration and external stdio MCP server forms.
 */

import { cn } from "cn";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/Button";
import { FormFieldDescription, FormFieldLabel } from "@/components/FormField";
import { Input } from "@/components/ui/input";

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

export interface CommandArgsEditorProps {
  args: readonly string[];
  onChange: (nextArgs: string[]) => void;
  label: string;
  hint?: string;
  emptyHint?: string;
  addLabel: string;
  placeholder: string;
  moveUpLabel: string;
  moveDownLabel: string;
  removeLabel: string;
  disabled?: boolean;
  framed?: boolean;
  allowReorder?: boolean;
  rowIds?: readonly string[];
  onAdd?: () => void;
  onRemove?: (index: number) => void;
  onMove?: (index: number, delta: -1 | 1) => void;
  editorTestId?: string;
  addButtonTestId?: string;
  inputTestIdPrefix?: string;
  className?: string;
}

// Renders a line-by-line literal argv editor with add, verbatim edit, optional reorder, and remove controls.
export function CommandArgsEditor({
  args,
  onChange,
  label,
  hint,
  emptyHint,
  addLabel,
  placeholder,
  moveUpLabel,
  moveDownLabel,
  removeLabel,
  disabled = false,
  framed = true,
  allowReorder = true,
  rowIds: controlledRowIds,
  onAdd,
  onRemove,
  onMove,
  editorTestId = "command-args-editor",
  addButtonTestId = "command-add-arg-button",
  inputTestIdPrefix = "command-arg-input",
  className,
}: CommandArgsEditorProps) {
  const nextKeySeq = useRef(args.length);
  const [internalRowIds, setInternalRowIds] = useState<string[]>(() =>
    args.map((_, idx) => `arg-row-${idx}`),
  );
  const activeRowIds = controlledRowIds ?? internalRowIds;

  // Synchronizes uncontrolled row keys to `args.length` before mutating rows after external resets.
  const syncRowIds = (prev: string[]): string[] =>
    prev.length === args.length
      ? [...prev]
      : args.map(() => `arg-row-${nextKeySeq.current++}`);

  // Appends a new empty argument row and synchronizes internal row keys when uncontrolled.
  const handleAdd = () => {
    if (onAdd) {
      onAdd();
      return;
    }
    const nextId = `arg-row-${nextKeySeq.current++}`;
    setInternalRowIds((prev) => [...syncRowIds(prev), nextId]);
    onChange(appendLiteralArg(args));
  };

  // Removes the argument at the specified index and updates internal row keys when uncontrolled.
  const handleRemove = (index: number) => {
    if (onRemove) {
      onRemove(index);
      return;
    }
    setInternalRowIds((prev) =>
      syncRowIds(prev).filter((_, idx) => idx !== index),
    );
    onChange(removeLiteralArg(args, index));
  };

  // Reorders an argument row up or down while keeping row keys paired with their values.
  const handleMove = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= args.length) return;
    if (onMove) {
      onMove(index, delta);
      return;
    }
    if (!controlledRowIds) {
      setInternalRowIds((prev) => {
        const synced = syncRowIds(prev);
        const [moved] = synced.splice(index, 1);
        if (moved !== undefined) synced.splice(target, 0, moved);
        return synced;
      });
    }
    onChange(moveLiteralArg(args, index, delta));
  };

  return (
    <div
      data-testid={editorTestId}
      className={cn(
        "flex flex-col",
        framed
          ? "gap-2 rounded-lg border border-border-subtle bg-surface p-3"
          : "gap-1.5",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <FormFieldLabel
            className={framed ? undefined : "text-xs text-muted-foreground"}
          >
            {label}
          </FormFieldLabel>
          {hint && (
            <FormFieldDescription className="text-xs">
              {hint}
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
          {addLabel}
        </Button>
      </div>

      {args.length === 0 ? (
        emptyHint ? (
          <p className="text-xs text-subtle-foreground">{emptyHint}</p>
        ) : null
      ) : (
        <div className="flex flex-col gap-1.5">
          {args.map((arg, index) => {
            const rowKey = activeRowIds[index] ?? `arg-fallback-${index}`;
            return (
              <div key={rowKey} className="flex items-center gap-1.5">
                <Input
                  type="text"
                  data-testid={`${inputTestIdPrefix}-${index}`}
                  aria-label={placeholder}
                  placeholder={placeholder}
                  disabled={disabled}
                  value={arg}
                  onChange={(event) =>
                    onChange(updateLiteralArg(args, index, event.target.value))
                  }
                  className="h-8 min-w-0 flex-1 border-input-border bg-input font-mono text-sm text-foreground placeholder:text-subtle-foreground"
                />
                {allowReorder && (
                  <>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled || index === 0}
                      aria-label={moveUpLabel}
                      onClick={() => handleMove(index, -1)}
                    >
                      <ArrowUp />
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon-xs"
                      disabled={disabled || index === args.length - 1}
                      aria-label={moveDownLabel}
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
                  aria-label={removeLabel}
                  onClick={() => handleRemove(index)}
                  className="text-muted-foreground hover:text-destructive-surface-foreground"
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
