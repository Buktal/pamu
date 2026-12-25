/**
 * Composer `+` quick action menu shared by HomeView and ThreadComposerArea.
 * Consolidates native multi-file attachment picking, `@` workspace reference insertion,
 * `/` slash command insertion, and a compact bottom shortcut hint strip (`@` / `$` / `/`).
 */
import { AtSign, Paperclip, Plus, Terminal } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { ShortcutKbd } from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Separator } from "@/components/ui/separator";

export interface ComposerActionMenuBodyProps {
  workspaceAvailable: boolean;
  extraItems?: ReactNode;
  onPickAttachments: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
  asMenuItems?: boolean;
}

// Renders the interior action rows and bottom `@` / `/` quick-trigger hint strip.
export function ComposerActionMenuBody({
  workspaceAvailable,
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
  asMenuItems = false,
}: ComposerActionMenuBodyProps) {
  const { t } = useTranslation();

  const renderActionRow = (
    testId: string,
    icon: ReactNode,
    label: string,
    onClick: () => void,
    disabled = false,
  ) => {
    if (asMenuItems) {
      return (
        <AppDropdownMenuItem
          data-testid={testId}
          disabled={disabled}
          onClick={onClick}
          className="gap-2 px-2.5 py-1.5"
        >
          {icon}
          <span className="truncate">{label}</span>
        </AppDropdownMenuItem>
      );
    }
    return (
      <Button
        type="button"
        variant="ghost"
        size="sm"
        data-testid={testId}
        disabled={disabled}
        onClick={onClick}
        className="w-full justify-start gap-2 rounded-md px-2.5 text-sm font-normal text-popover-foreground"
      >
        {icon}
        <span className="truncate">{label}</span>
      </Button>
    );
  };

  const actionRows = (
    <>
      {renderActionRow(
        "composer-plus-add-attachments",
        <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusAddAttachments"),
        onPickAttachments,
      )}
      {renderActionRow(
        "composer-plus-insert-mention",
        <AtSign className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusInsertMention"),
        onInsertMention,
        !workspaceAvailable,
      )}
      {renderActionRow(
        "composer-plus-insert-slash",
        <Terminal className="size-3.5 shrink-0 text-muted-foreground" />,
        t("composer.plusInsertSlash"),
        onInsertSlash,
      )}
      {extraItems}
    </>
  );

  return (
    <>
      {asMenuItems ? (
        <DropdownMenuGroup>{actionRows}</DropdownMenuGroup>
      ) : (
        actionRows
      )}
      {asMenuItems ? (
        <DropdownMenuSeparator className="my-1 bg-border-subtle" />
      ) : (
        <Separator className="my-1 bg-border-subtle" />
      )}
      <div
        data-testid="composer-plus-shortcut-hints"
        className="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-1.5 text-xs text-muted-foreground"
      >
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-4 p-0 text-foreground">@</ShortcutKbd>
          <span>{t("composer.plusHintMention")}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-4 p-0 text-foreground">$</ShortcutKbd>
          <span>{t("composer.plusHintSkill")}</span>
        </span>
        <span className="inline-flex shrink-0 items-center gap-1.5">
          <ShortcutKbd className="size-4 p-0 text-foreground">/</ShortcutKbd>
          <span>{t("composer.plusHintSlash")}</span>
        </span>
      </div>
    </>
  );
}

export interface ComposerActionMenuProps {
  disabled?: boolean;
  workspaceAvailable: boolean;
  triggerTestId?: string;
  extraItems?: ReactNode;
  onPickAttachments: () => void;
  onInsertMention: () => void;
  onInsertSlash: () => void;
}

// Renders the left `+` quick-action dropdown menu button for both HomeView and ThreadComposerArea.
export function ComposerActionMenu({
  disabled = false,
  workspaceAvailable,
  triggerTestId = "composer-plus-menu-trigger",
  extraItems,
  onPickAttachments,
  onInsertMention,
  onInsertSlash,
}: ComposerActionMenuProps) {
  const { t } = useTranslation();

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              disabled={disabled}
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  disabled={disabled}
                  data-testid={triggerTestId}
                  aria-label={t("composer.plusMenuLabel")}
                  className="shrink-0 rounded-lg text-muted-foreground hover:text-foreground"
                />
              }
            />
          }
        >
          <Plus className="size-4" />
        </TooltipTrigger>
        <AppTooltipContent side="top">
          <span className="text-sm">{t("composer.plusMenuLabel")}</span>
        </AppTooltipContent>
      </Tooltip>
      <AppDropdownMenuContent
        align="start"
        side="top"
        sideOffset={6}
        data-testid="composer-plus-menu-content"
        className="w-60"
      >
        <ComposerActionMenuBody
          asMenuItems
          workspaceAvailable={workspaceAvailable}
          extraItems={extraItems}
          onPickAttachments={onPickAttachments}
          onInsertMention={onInsertMention}
          onInsertSlash={onInsertSlash}
        />
      </AppDropdownMenuContent>
    </DropdownMenu>
  );
}
