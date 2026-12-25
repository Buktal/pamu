/**
 * Compact single-row identity header for an agent instance: accent color popover, editable name,
 * enabled switch, default marker or "Set default" action, and delete for non-built-in instances.
 */

import type { ProviderAccentColor } from "@pamu/contracts";
import { cn } from "cn";
import { Pencil, Star, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { isImeComposing } from "@/lib/shortcuts";
import {
  PROVIDER_ACCENT_COLORS,
  PROVIDER_ACCENT_DOT_CLASS,
  resolveAccentDotClass,
} from "./providerDescriptorUi";
import type { ProviderInstanceState } from "./status/useProviderInstances";

export interface ProviderDetailHeaderProps {
  active: ProviderInstanceState;
  displayName: string;
  accentColor: ProviderAccentColor | null;
  onDisplayNameChange: (value: string) => void;
  onAccentColorChange: (color: ProviderAccentColor) => void;
  onToggleEnabled: (enabled: boolean) => void;
  onSetDefault: () => void;
  onRequestDelete: () => void;
}

// Renders the vertical accent bar trigger and its swatch popover (shape-separated from status dots).
function AccentColorPicker({
  active,
  accentColor,
  onAccentColorChange,
}: Pick<
  ProviderDetailHeaderProps,
  "active" | "accentColor" | "onAccentColorChange"
>) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="detail-accent-picker-trigger"
            aria-label={t("provider.accentColorLabel")}
            className="inline-flex h-8 w-6 shrink-0 items-center justify-center rounded-md border border-transparent transition-colors hover:border-border-subtle hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        <span
          className={cn(
            "h-4 w-1 rounded-full",
            resolveAccentDotClass(accentColor, active.instance.providerKind),
          )}
        />
      </PopoverTrigger>
      <AppPopoverContent align="start" side="bottom" className="w-auto p-2">
        <div className="flex items-center gap-1.5">
          {PROVIDER_ACCENT_COLORS.map((color: ProviderAccentColor) => {
            const selected = accentColor === color;
            return (
              <Pressable
                key={color}
                type="button"
                data-testid={`detail-accent-${color}`}
                aria-label={color}
                aria-pressed={selected}
                onClick={() => onAccentColorChange(color)}
                className={cn(
                  "inline-flex size-6 items-center justify-center rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "border-foreground bg-selected"
                    : "border-transparent hover:border-border-hover",
                )}
              >
                <span
                  className={cn(
                    "size-3 rounded-full",
                    PROVIDER_ACCENT_DOT_CLASS[color],
                  )}
                />
              </Pressable>
            );
          })}
        </div>
      </AppPopoverContent>
    </Popover>
  );
}

// Renders the compact identity header row for the selected instance.
export function ProviderDetailHeader({
  active,
  displayName,
  accentColor,
  onDisplayNameChange,
  onAccentColorChange,
  onToggleEnabled,
  onSetDefault,
  onRequestDelete,
}: ProviderDetailHeaderProps) {
  const { t } = useTranslation();
  const kindName = t(active.meta.shortNameKey);
  const [editingName, setEditingName] = useState(
    !active.instance.builtinDefault,
  );
  const showNameInput = !active.instance.builtinDefault || editingName;

  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex min-w-0 items-center gap-1.5">
        <AccentColorPicker
          active={active}
          accentColor={accentColor}
          onAccentColorChange={onAccentColorChange}
        />
        {showNameInput ? (
          <Input
            type="text"
            autoFocus={editingName && active.instance.builtinDefault}
            data-testid="instance-display-name-input"
            aria-label={t("provider.displayNameLabel")}
            value={displayName}
            onChange={(event) => onDisplayNameChange(event.target.value)}
            onBlur={() => {
              if (active.instance.builtinDefault) setEditingName(false);
            }}
            onKeyDown={(event) => {
              if (isImeComposing(event.nativeEvent)) return;
              if (
                active.instance.builtinDefault &&
                (event.key === "Enter" || event.key === "Escape")
              ) {
                setEditingName(false);
              }
            }}
            className="h-8 w-52 min-w-0 border-input-border bg-input text-base font-semibold text-foreground"
          />
        ) : (
          <div className="flex min-w-0 items-center gap-1">
            <h2 className="truncate text-lg font-semibold text-foreground">
              {displayName.trim() || kindName}
            </h2>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              data-testid="instance-edit-name-button"
              aria-label={t("provider.editDisplayNameLabel")}
              onClick={() => setEditingName(true)}
              className="text-muted-foreground hover:text-foreground"
            >
              <Pencil />
            </Button>
          </div>
        )}
        {displayName.trim() !== kindName && (
          <span className="truncate text-sm text-muted-foreground">
            {kindName}
          </span>
        )}
      </div>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        <span className="text-sm text-muted-foreground">
          {t("provider.enableSwitchLabel")}
        </span>
        <ToggleSwitch
          checked={active.instance.enabled}
          ariaLabel={t("provider.toggleInstanceEnabled", {
            name: active.instance.displayName,
          })}
          testId="detail-instance-enable-switch"
          onCheckedChange={onToggleEnabled}
        />
        {active.isDefault ? (
          <StatusBadge tone="neutral" data-testid="default-instance-badge">
            {t("provider.defaultBadge")}
          </StatusBadge>
        ) : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="set-default-instance-button"
            disabled={!active.instance.enabled}
            onClick={onSetDefault}
          >
            <Star data-icon="inline-start" />
            {t("provider.setAsDefault")}
          </Button>
        )}
        {!active.instance.builtinDefault && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-testid="delete-instance-button"
            aria-label={t("provider.deleteInstance")}
            onClick={onRequestDelete}
            className="text-muted-foreground hover:text-destructive-surface-foreground"
          >
            <Trash2 />
          </Button>
        )}
      </div>
    </div>
  );
}
