/**
 * Full-width identity header for the selected agent detail page:
 * Row 1 holds the live animated avatar, editable name, Enable toggle, Default badge/CTA, and Delete.
 * Row 2 displays the live 10-color `AgentAvatarColorPicker` directly inline.
 */

import type { ProviderAccentColor } from "@pamu/contracts";
import { Pencil, Star, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { AgentAvatar, AgentAvatarColorPicker } from "@/components/agent-avatar";
import { Button } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import { buildAccentColorLabels } from "./providerDescriptorUi";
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

// Renders the two-row detail header with inline 10-color live avatar picker and equal-status Delete.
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
  const fullName = t(active.meta.nameKey);
  const trimmedName = displayName.trim();
  const showKindSubtitle =
    trimmedName.length > 0 &&
    trimmedName.toLowerCase() !== kindName.toLowerCase() &&
    trimmedName.toLowerCase() !== fullName.toLowerCase();
  const colorLabels = buildAccentColorLabels(t);
  const [editingName, setEditingName] = useState(false);
  const [nameBeforeEdit, setNameBeforeEdit] = useState(displayName);

  return (
    <header className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <AgentAvatar
            color={accentColor}
            providerKind={active.instance.providerKind}
            state={active.isProbing ? "scanning" : "idle"}
            motionPaused={!active.instance.enabled}
            className="size-8"
          />
          <div className="flex min-w-0 flex-col">
            {editingName ? (
              <Input
                type="text"
                autoFocus
                data-testid="instance-display-name-input"
                aria-label={t("provider.displayNameLabel")}
                value={displayName}
                onChange={(event) => onDisplayNameChange(event.target.value)}
                onBlur={() => setEditingName(false)}
                onKeyDown={(event) => {
                  if (isImeComposing(event.nativeEvent)) return;
                  if (event.key === "Escape") {
                    event.preventDefault();
                    event.stopPropagation();
                    onDisplayNameChange(nameBeforeEdit);
                    setEditingName(false);
                  } else if (event.key === "Enter") {
                    event.preventDefault();
                    setEditingName(false);
                  }
                }}
                className="h-8 w-56 min-w-0 border-input-border bg-input text-base font-semibold text-foreground"
              />
            ) : (
              <div className="flex min-w-0 items-center gap-1.5">
                <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground lg:text-3xl">
                  {trimmedName || kindName}
                </h1>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  data-testid="instance-edit-name-button"
                  aria-label={t("provider.editDisplayNameLabel")}
                  onClick={() => {
                    setNameBeforeEdit(displayName);
                    setEditingName(true);
                  }}
                  className="text-muted-foreground hover:text-foreground"
                >
                  <Pencil />
                </Button>
              </div>
            )}
            {showKindSubtitle && (
              <span className="truncate text-xs text-subtle-foreground">
                {kindName}
              </span>
            )}
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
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
          </div>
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
        </div>
      </div>

      <AgentAvatarColorPicker
        value={accentColor}
        ariaLabel={t("provider.accentColorLabel")}
        colorLabels={colorLabels}
        testIdPrefix="detail-accent"
        onChange={onAccentColorChange}
      />
    </header>
  );
}
