/**
 * Shared virtualized composer token popover powered by `@tanstack/react-virtual`.
 * Shared across `@` workspace references, `/` slash commands, and `$` skills with
 * hidden scrollbars, top/bottom CSS fade masks, and a quiet empty-query search hint.
 */
import type { SkillEntry } from "@pamu/contracts";
import { useVirtualizer } from "@tanstack/react-virtual";
import { cn } from "cn";
import type { TFunction } from "i18next";
import { AlertCircle, Terminal, WandSparkles } from "lucide-react";
import { type ReactNode, useEffect, useId, useRef } from "react";
import { Pressable } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import {
  getComboboxOptionId,
  useComboboxAriaBridgeRegistration,
} from "@/components/searchable-combobox";
import type { ComposerTokenTrigger } from "./tokenTriggers";
import { usePopoverScrollMask } from "./useLexicalTokenPopover";

export interface ComposerTokenPopoverItem {
  id: string;
  label: string;
  secondary?: string;
  secondaryMono?: boolean;
  kind?: "file" | "directory" | "command";
  hideIcon?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
}

export interface ComposerTokenPopoverProps {
  open: boolean;
  trigger: ComposerTokenTrigger;
  title: string;
  showHeader?: boolean;
  items: readonly ComposerTokenPopoverItem[];
  selectedIndex: number;
  loading?: boolean;
  errorText?: string | null;
  emptyText: string;
  hasQuery?: boolean;
  searchHint?: string;
  onSelect: (index: number) => void;
  onHover?: (index: number) => void;
}

export const POPOVER_ROW_HEIGHT_PX = 34;

// Projects one ranked skill into a row for `ComposerTokenPopover`.
export function buildSkillPopoverItem(
  skill: SkillEntry,
  t: TFunction,
  id: string = skill.id,
): ComposerTokenPopoverItem {
  const scopeLabel = t(`extensions.skillScopeInline.${skill.scope}`);
  const detail = skill.description.trim();
  return {
    id,
    label: skill.name,
    secondary: detail ? `${scopeLabel} · ${detail}` : scopeLabel,
    kind: "command",
    icon: <WandSparkles className="size-4 shrink-0 text-muted-foreground" />,
  };
}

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
  showHeader = false,
  items,
  selectedIndex,
  loading = false,
  errorText = null,
  emptyText,
  hasQuery = false,
  searchHint,
  onSelect,
  onHover,
}: ComposerTokenPopoverProps) {
  const listboxId = useId();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { maskStyle, onScroll } = usePopoverScrollMask(
    scrollRef,
    open && items.length > 0,
    items.length,
  );

  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => items[index]?.id ?? index,
    estimateSize: () => POPOVER_ROW_HEIGHT_PX,
    initialRect: { width: 320, height: 240 },
    overscan: 8,
  });

  // Keeps the keyboard-highlighted row scrolled into view inside the virtualized viewport.
  useEffect(() => {
    if (!open || items.length === 0) return;
    if (selectedIndex < 0 || selectedIndex >= items.length) return;
    virtualizer.scrollToIndex(selectedIndex, { align: "auto" });
  }, [items.length, open, selectedIndex, virtualizer]);

  const virtualItems = virtualizer.getVirtualItems();
  const hasRenderedListbox = open && !errorText && items.length > 0;
  const isActiveRowRendered =
    hasRenderedListbox &&
    !loading &&
    selectedIndex >= 0 &&
    selectedIndex < items.length &&
    virtualItems.some((row) => row.index === selectedIndex);
  const activeOptionId = isActiveRowRendered
    ? getComboboxOptionId(listboxId, selectedIndex)
    : undefined;

  useComboboxAriaBridgeRegistration({
    sourceId: listboxId,
    open,
    controlsId: hasRenderedListbox ? listboxId : undefined,
    activeDescendantId: activeOptionId,
  });

  if (!open) {
    return null;
  }

  return (
    <div
      data-testid="composer-token-popover"
      data-trigger={trigger}
      data-slot="popover-content"
      className="absolute right-0 bottom-full left-0 z-30 mb-1.5 overflow-hidden rounded-xl border border-border bg-menu text-popover-foreground shadow-md"
    >
      {showHeader && items.length > 0 && !errorText && (
        <div className="flex h-8 items-center justify-between px-4 pt-1">
          <span className="text-sm font-medium text-subtle-foreground">
            {title}
          </span>
          {loading && <AppSpinner className="size-3 text-muted-foreground" />}
        </div>
      )}

      {errorText ? (
        <StatusAlert
          tone="destructive"
          data-testid="composer-token-popover-error"
          icon={<AlertCircle />}
          className="rounded-none border-0 px-4 py-2.5"
        >
          <span className="min-w-0 truncate">{errorText}</span>
        </StatusAlert>
      ) : items.length === 0 ? (
        loading ? (
          <div className="flex h-10 items-center gap-2 px-4 text-sm text-subtle-foreground">
            <AppSpinner className="size-3.5 text-muted-foreground" />
            <span>{title}</span>
          </div>
        ) : (
          <div
            data-testid="composer-token-popover-empty"
            className="px-4 py-3 text-sm text-subtle-foreground"
          >
            {emptyText}
          </div>
        )
      ) : (
        <div
          id={listboxId}
          ref={scrollRef}
          role="listbox"
          aria-label={title}
          onScroll={onScroll}
          style={maskStyle}
          className="pamu-scrollbar-hidden max-h-60 overflow-y-auto px-1.5 py-1.5 [overflow-anchor:none]"
        >
          <div
            role="presentation"
            className="relative w-full"
            style={{ height: `${virtualizer.getTotalSize()}px` }}
          >
            {virtualItems.map((virtualRow) => {
              const item = items[virtualRow.index];
              if (!item) return null;
              const isSelected = virtualRow.index === selectedIndex;
              const isDisabled = Boolean(item.disabled);
              return (
                <div
                  key={virtualRow.key}
                  role="presentation"
                  className="absolute top-0 left-0 w-full"
                  style={{
                    height: `${virtualRow.size}px`,
                    transform: `translateY(${virtualRow.start}px)`,
                  }}
                >
                  <Pressable
                    id={getComboboxOptionId(listboxId, virtualRow.index)}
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
                      "flex h-8 w-full items-center gap-2.5 rounded-lg px-3 text-left transition-colors",
                      isDisabled
                        ? "cursor-not-allowed opacity-50"
                        : isSelected
                          ? "bg-selected text-foreground"
                          : "text-popover-foreground hover:bg-hover",
                    )}
                  >
                    {!item.hideIcon &&
                      (item.icon ?? (
                        <DefaultPopoverItemIcon
                          kind={item.kind}
                          label={item.label}
                        />
                      ))}
                    <span className="max-w-[46%] shrink-0 truncate text-sm font-medium text-foreground">
                      {item.label}
                    </span>
                    {item.secondary && (
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate text-sm text-subtle-foreground",
                          item.secondaryMono && "font-mono",
                        )}
                      >
                        {item.secondary}
                      </span>
                    )}
                  </Pressable>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {!hasQuery &&
        searchHint &&
        !errorText &&
        (loading || items.length > 0) && (
          <div
            data-testid="composer-token-popover-hint"
            className="flex items-center border-t border-border-subtle px-4 py-2 text-xs text-muted-foreground"
          >
            <span className="truncate">{searchHint}</span>
          </div>
        )}
    </div>
  );
}
