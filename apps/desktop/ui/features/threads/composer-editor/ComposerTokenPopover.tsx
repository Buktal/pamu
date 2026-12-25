/**
 * Shared virtualized composer token popover powered by `@tanstack/react-virtual`.
 * Shared across `@` workspace reference search and `/` slash commands.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import { AlertCircle, Terminal } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import type { ComposerTokenTrigger } from "./tokenTriggers";

export interface ComposerTokenPopoverItem {
  id: string;
  label: string;
  secondary?: string;
  kind?: "file" | "directory" | "command";
  badge?: string;
  disabled?: boolean;
  icon?: ReactNode;
}

export interface ComposerTokenPopoverProps {
  open: boolean;
  trigger: ComposerTokenTrigger;
  title: string;
  items: readonly ComposerTokenPopoverItem[];
  selectedIndex: number;
  loading?: boolean;
  errorText?: string | null;
  emptyText: string;
  footerHint?: string;
  onSelect: (index: number) => void;
  onHover?: (index: number) => void;
}

const POPOVER_ROW_HEIGHT_PX = 34;

// Renders the default semantic icon for a file, directory, or command popover row.
function DefaultPopoverItemIcon({
  kind,
  label,
}: {
  kind?: ComposerTokenPopoverItem["kind"];
  label: string;
}) {
  if (kind === "command") {
    return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
  }
  return (
    <WorkspaceFileIcon
      name={label}
      kind={kind === "directory" ? "directory" : "file"}
      className="size-4 shrink-0"
    />
  );
}

// Virtualized floating completion list anchored above the composer shell.
export function ComposerTokenPopover({
  open,
  trigger,
  title,
  items,
  selectedIndex,
  loading = false,
  errorText = null,
  emptyText,
  footerHint,
  onSelect,
  onHover,
}: ComposerTokenPopoverProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => items[index]?.id ?? index,
    estimateSize: () => POPOVER_ROW_HEIGHT_PX,
    overscan: 8,
  });

  // Keeps the keyboard-highlighted row scrolled into view inside the virtualized viewport.
  useEffect(() => {
    if (!open || items.length === 0) return;
    if (selectedIndex < 0 || selectedIndex >= items.length) return;
    virtualizer.scrollToIndex(selectedIndex, { align: "auto" });
  }, [items.length, open, selectedIndex, virtualizer]);

  if (!open) {
    return null;
  }

  return (
    <div
      data-testid="composer-token-popover"
      data-trigger={trigger}
      data-slot="popover-content"
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-composer-soft"
    >
      <div className="flex items-center justify-between border-b border-border-subtle px-3 py-1.5">
        <span className="text-xs font-medium text-muted-foreground">
          {title}
        </span>
        {loading && <AppSpinner className="size-3 text-muted-foreground" />}
      </div>

      {errorText ? (
        <StatusAlert
          tone="destructive"
          data-testid="composer-token-popover-error"
          icon={<AlertCircle />}
          className="rounded-none border-0 px-3 py-2.5"
        >
          <span className="min-w-0 truncate">{errorText}</span>
        </StatusAlert>
      ) : items.length === 0 ? (
        <div
          data-testid="composer-token-popover-empty"
          className="px-3 py-3 text-sm text-subtle-foreground"
        >
          {emptyText}
        </div>
      ) : (
        <div
          ref={scrollRef}
          role="listbox"
          aria-label={title}
          className="max-h-56 overflow-y-auto p-1 [scrollbar-gutter:stable]"
        >
          <div
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualizer.getVirtualItems().map((virtualRow) => {
              const item = items[virtualRow.index];
              if (!item) return null;
              const isSelected = virtualRow.index === selectedIndex;
              const isDisabled = Boolean(item.disabled);
              return (
                <div
                  key={virtualRow.key}
                  className="absolute top-0 left-0 w-full"
                  style={{
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <Pressable
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    aria-disabled={isDisabled}
                    disabled={isDisabled}
                    data-testid="composer-token-option"
                    data-option-id={item.id}
                    data-option-index={virtualRow.index}
                    data-selected={isSelected ? "true" : "false"}
                    onMouseDown={(event) => {
                      event.preventDefault();
                      if (!isDisabled) {
                        onSelect(virtualRow.index);
                      }
                    }}
                    onMouseEnter={() => {
                      if (!isDisabled) {
                        onHover?.(virtualRow.index);
                      }
                    }}
                    className={cn(
                      "flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left transition-colors",
                      isDisabled
                        ? "cursor-not-allowed opacity-50"
                        : isSelected
                          ? "bg-selected text-foreground"
                          : "text-popover-foreground hover:bg-surface-hover",
                    )}
                  >
                    {item.icon ?? (
                      <DefaultPopoverItemIcon
                        kind={item.kind}
                        label={item.label}
                      />
                    )}
                    <span className="max-w-[55%] min-w-0 truncate text-sm font-medium text-foreground">
                      {item.label}
                    </span>
                    {item.secondary && (
                      <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted-foreground">
                        {item.secondary}
                      </span>
                    )}
                    {item.badge && (
                      <StatusBadge tone="neutral" className="shrink-0 border-0">
                        {item.badge}
                      </StatusBadge>
                    )}
                  </Pressable>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {footerHint && (
        <div className="border-t border-border-subtle px-3 py-1 text-xs text-subtle-foreground">
          {footerHint}
        </div>
      )}
    </div>
  );
}
