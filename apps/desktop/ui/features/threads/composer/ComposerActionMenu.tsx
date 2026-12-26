/**
 * Composer `+` quick action panel anchored across the full composer width when an anchor ref
 * is provided. Groups file/reference/slash/skill triggers, up to 5 discovered workspace skills,
 * and a unified bottom shortcut legend (`@` / `/` / `$`) with full keyboard navigation.
 */

import type { SkillEntry, SkillReference } from "@pamu/contracts";
import { cn } from "cn";
import { AtSign, Paperclip, Plus, Sparkles, Terminal } from "lucide-react";
import { type ReactNode, type RefObject, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import {
  AppPopoverContent,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { isImeComposing } from "@/lib/shortcuts";
import {
  filterEnabledSkills,
  rankComposerSkills,
  toSkillReference,
} from "@/lib/skillUtils";
import { useSettingsStore, useWorkspaceExtensionsQuery } from "@/state";

const MAX_QUICK_SKILLS = 5;
const EMPTY_SKILLS: readonly SkillEntry[] = [];

export interface ComposerActionMenuBodyProps {
  workspaceAvailable: boolean;
  extraItems?: ReactNode;
  onPickAttachments?: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  onInsertSkill?: () => void;
  skills?: readonly SkillEntry[];
  onSelectSkill?: (skill: SkillReference) => void;
  onClose?: () => void;
  activeIndex?: number;
  onHoverIndex?: (index: number | null) => void;
}

// Renders one spacious rounded-lg action row inside the composer `+` panel.
function ActionPanelRow({
  testId,
  icon,
  label,
  description,
  disabled = false,
  selected = false,
  onClick,
  onHover,
  onFocus,
}: {
  testId?: string;
  icon: ReactNode;
  label: string;
  description?: string;
  disabled?: boolean;
  selected?: boolean;
  onClick: () => void;
  onHover?: () => void;
  onFocus?: () => void;
}) {
  return (
    <Pressable
      type="button"
      role="option"
      aria-selected={selected}
      data-testid={testId}
      data-action-option={disabled ? undefined : "true"}
      disabled={disabled}
      onClick={onClick}
      onMouseEnter={onHover}
      onFocus={onFocus}
      className={cn(
        "flex h-8 w-full items-center gap-2.5 rounded-lg px-3 text-left text-base text-popover-foreground transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
        selected ? "bg-selected text-foreground" : "hover:bg-hover",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="shrink-0 truncate font-medium text-foreground">
        {label}
      </span>
      {description && (
        <span className="min-w-0 flex-1 truncate text-sm text-subtle-foreground">
          {description}
        </span>
      )}
    </Pressable>
  );
}

// Renders the grouped `+` action panel interior (Add section, optional Skills preview, and shortcut legend).
export function ComposerActionMenuBody({
  workspaceAvailable,
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
  onInsertSkill,
  skills = EMPTY_SKILLS,
  onSelectSkill,
  onClose,
  activeIndex,
  onHoverIndex,
}: ComposerActionMenuBodyProps) {
  const { t } = useTranslation();
  const runAndClose = (callback: () => void) => {
    onClose?.();
    callback();
  };
  let rowIndex = 0;
  const nextIndex = () => {
    const idx = rowIndex;
    rowIndex += 1;
    return idx;
  };
  const attachIdx = onPickAttachments ? nextIndex() : -1;
  const mentionIdx = nextIndex();
  const slashIdx = nextIndex();
  const skillTriggerIdx = onInsertSkill ? nextIndex() : -1;
  const showSkills = Boolean(onSelectSkill && skills.length > 0);

  return (
    <div data-testid="composer-plus-menu-body" className="flex flex-col">
      <div
        role="listbox"
        aria-label={t("composer.plusMenuLabel")}
        onMouseLeave={() => onHoverIndex?.(null)}
        className="flex max-h-80 flex-col gap-0.5 overflow-y-auto p-1.5"
      >
        <div className="px-3 pt-1.5 pb-1 text-xs font-medium text-muted-foreground">
          {t("composer.plusSectionAdd")}
        </div>
        {onPickAttachments && (
          <ActionPanelRow
            testId="composer-plus-add-attachments"
            icon={<Paperclip className="size-4" />}
            label={t("composer.plusAddAttachments")}
            selected={activeIndex === attachIdx}
            onHover={() => onHoverIndex?.(attachIdx)}
            onFocus={() => onHoverIndex?.(attachIdx)}
            onClick={() => runAndClose(onPickAttachments)}
          />
        )}
        <ActionPanelRow
          testId="composer-plus-insert-mention"
          icon={<AtSign className="size-4" />}
          label={t("composer.plusInsertMention")}
          disabled={!workspaceAvailable}
          selected={activeIndex === mentionIdx}
          onHover={() => onHoverIndex?.(mentionIdx)}
          onFocus={() => onHoverIndex?.(mentionIdx)}
          onClick={() => runAndClose(onInsertMention)}
        />
        <ActionPanelRow
          testId="composer-plus-insert-slash"
          icon={<Terminal className="size-4" />}
          label={t("composer.plusInsertSlash")}
          selected={activeIndex === slashIdx}
          onHover={() => onHoverIndex?.(slashIdx)}
          onFocus={() => onHoverIndex?.(slashIdx)}
          onClick={() => runAndClose(onInsertSlash)}
        />
        {onInsertSkill && (
          <ActionPanelRow
            testId="composer-plus-insert-skill"
            icon={<Sparkles className="size-4" />}
            label={t("composer.plusInsertSkill")}
            selected={activeIndex === skillTriggerIdx}
            onHover={() => onHoverIndex?.(skillTriggerIdx)}
            onFocus={() => onHoverIndex?.(skillTriggerIdx)}
            onClick={() => runAndClose(onInsertSkill)}
          />
        )}
        {extraItems}

        {showSkills && onSelectSkill && (
          <>
            <div className="mt-1 border-t border-border-subtle px-3 pt-2.5 pb-1 text-xs font-medium text-muted-foreground">
              {t("composer.plusSectionSkills")}
            </div>
            {skills.map((skill) => {
              const skillIdx = nextIndex();
              return (
                <ActionPanelRow
                  key={skill.id}
                  testId={`composer-plus-skill-${skill.name}`}
                  icon={<Sparkles className="size-4" />}
                  label={skill.name}
                  description={skill.description}
                  selected={activeIndex === skillIdx}
                  onHover={() => onHoverIndex?.(skillIdx)}
                  onFocus={() => onHoverIndex?.(skillIdx)}
                  onClick={() =>
                    runAndClose(() => onSelectSkill(toSkillReference(skill)))
                  }
                />
              );
            })}
          </>
        )}
      </div>

      <div
        data-testid="composer-plus-shortcut-hints"
        className="flex flex-wrap items-center gap-x-4 gap-y-1.5 border-t border-border-subtle px-3.5 py-2.5 text-xs text-muted-foreground"
      >
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-5 shrink-0 px-0 text-xs text-foreground">
            @
          </ShortcutKbd>
          <span>{t("composer.plusHintMention")}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-5 shrink-0 px-0 text-xs text-foreground">
            /
          </ShortcutKbd>
          <span>{t("composer.plusHintSlash")}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-5 shrink-0 px-0 text-xs text-foreground">
            $
          </ShortcutKbd>
          <span>{t("composer.plusHintSkill")}</span>
        </span>
      </div>
    </div>
  );
}

export interface ComposerActionMenuProps {
  disabled?: boolean;
  workspaceAvailable: boolean;
  workspaceId?: string | null;
  worktreePath?: string | null;
  providerInstanceId?: string | null;
  activeProvider?: string | null;
  anchorRef?: RefObject<HTMLDivElement | null>;
  triggerTestId?: string;
  extraItems?: ReactNode;
  onPickAttachments?: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  onInsertSkill?: () => void;
  onSelectSkill?: (skill: SkillReference) => void;
}

// Renders the composer `+` quick-action panel anchored across the full composer width.
export function ComposerActionMenu({
  disabled = false,
  workspaceAvailable,
  workspaceId = null,
  worktreePath = null,
  providerInstanceId = null,
  activeProvider = null,
  anchorRef,
  triggerTestId = "composer-plus-menu-trigger",
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
  onInsertSkill,
  onSelectSkill,
}: ComposerActionMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | null>(null);
  const disabledUserSkills = useSettingsStore(
    (state) => state.settings.disabledUserSkills,
  );
  const { query: skillsQuery } = useWorkspaceExtensionsQuery({
    workspaceId,
    worktreePath,
    providerInstanceId,
    enabled: open && Boolean(onSelectSkill),
  });
  const topSkills = useMemo(() => {
    if (!onSelectSkill) return EMPTY_SKILLS;
    const raw = skillsQuery.data?.skills ?? EMPTY_SKILLS;
    return rankComposerSkills(
      filterEnabledSkills(raw, disabledUserSkills, { activeProvider }),
      "",
      activeProvider,
    ).slice(0, MAX_QUICK_SKILLS);
  }, [
    activeProvider,
    disabledUserSkills,
    onSelectSkill,
    skillsQuery.data?.skills,
  ]);

  const handlePanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (isImeComposing(event.nativeEvent)) return;
    const options = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        '[data-action-option="true"]:not(:disabled)',
      ),
    );
    if (options.length === 0) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      const focused = document.activeElement as HTMLButtonElement | null;
      const currentPos = focused ? options.indexOf(focused) : -1;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextPos =
        currentPos < 0
          ? delta > 0
            ? 0
            : options.length - 1
          : (currentPos + delta + options.length) % options.length;
      options[nextPos]?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      const focused = document.activeElement as HTMLButtonElement | null;
      if (focused && options.includes(focused)) {
        event.preventDefault();
        event.stopPropagation();
        focused.click();
      }
    }
  };

  return (
    <Popover
      open={open && !disabled}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) setActiveIndex(null);
      }}
    >
      <Tooltip disabled={open}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              disabled={disabled}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={disabled}
                  data-testid={triggerTestId}
                  aria-label={t("composer.plusMenuLabel")}
                  className="shrink-0 rounded-lg text-muted-foreground hover:bg-hover hover:text-foreground data-popup-open:bg-hover data-popup-open:text-foreground"
                />
              }
            >
              <Plus className="size-4" />
            </PopoverTrigger>
          }
        />
        <AppTooltipContent side="top">
          <span className="text-sm">{t("composer.plusMenuLabel")}</span>
        </AppTooltipContent>
      </Tooltip>
      <AppPopoverContent
        anchor={anchorRef}
        align="start"
        side="top"
        sideOffset={6}
        data-testid="composer-plus-menu-content"
        onKeyDown={handlePanelKeyDown}
        className={cn(
          anchorRef ? "w-(--anchor-width) max-w-[calc(100vw-1rem)]" : "w-80",
          "overflow-hidden rounded-xl border border-border bg-menu p-0 shadow-md",
        )}
      >
        <ComposerActionMenuBody
          workspaceAvailable={workspaceAvailable}
          extraItems={extraItems}
          onPickAttachments={onPickAttachments}
          onInsertMention={onInsertMention}
          onInsertSlash={onInsertSlash}
          onInsertSkill={onInsertSkill}
          skills={topSkills}
          onSelectSkill={onSelectSkill}
          onClose={() => setOpen(false)}
          activeIndex={activeIndex ?? undefined}
          onHoverIndex={setActiveIndex}
        />
      </AppPopoverContent>
    </Popover>
  );
}
