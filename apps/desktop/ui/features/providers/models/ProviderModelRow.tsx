/**
 * Single model row inside `ProviderModelsCard`, uniting CLI-discovered and custom models with
 * capability tags, favorite pin star, custom-only overflow menu (Edit/Remove), and chat visibility toggle.
 */

import { cn } from "cn";
import { MoreHorizontal, Pencil, Star, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  doesSlugRepeatDisplayName,
  type ProviderModelRowItem,
} from "./modelListHelpers";

interface ProviderModelRowProps {
  row: ProviderModelRowItem;
  busy: boolean;
  onToggleFavorite: (modelId: string, favorite: boolean) => void;
  onToggleVisible: (modelId: string, visible: boolean) => void;
  onEditCustom: (modelId: string) => void;
  onDeleteCustom: (modelId: string) => void;
}

// Renders one model entry row with capability metadata, favorite pin, and visibility toggle.
export function ProviderModelRow({
  row,
  busy,
  onToggleFavorite,
  onToggleVisible,
  onEditCustom,
  onDeleteCustom,
}: ProviderModelRowProps) {
  const { t } = useTranslation();
  const capabilityLabels: string[] = [];
  if (row.supportsVision) {
    capabilityLabels.push(t("provider.modelsCapVision"));
  }
  if (row.effortLevels.length > 0) {
    capabilityLabels.push(t("provider.modelsCapReasoning"));
  }
  if (row.pricingMode === "free") {
    capabilityLabels.push(t("provider.modelsPricingTagFree"));
  } else if (row.pricingMode === "custom") {
    capabilityLabels.push(t("provider.modelsPricingTagCustom"));
  }

  return (
    <div
      data-testid={`provider-model-row-${row.id}`}
      className="group/model-row flex min-h-11 items-center gap-3 px-4 py-2 transition-colors hover:bg-hover"
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2 gap-y-0.5">
        <span
          className={cn(
            "truncate text-sm font-medium",
            row.isHidden ? "text-subtle-foreground" : "text-foreground",
          )}
        >
          {row.displayName}
        </span>
        {row.isCustom && (
          <StatusBadge tone="neutral" data-testid="provider-model-custom-tag">
            {t("provider.modelsCustomTag")}
          </StatusBadge>
        )}
        {!doesSlugRepeatDisplayName(row.displayName, row.id) && (
          <code className="truncate font-mono text-xs text-subtle-foreground">
            {row.id}
          </code>
        )}
        {capabilityLabels.length > 0 && (
          <span className="truncate text-xs text-subtle-foreground">
            {capabilityLabels.join(" · ")}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {row.isCustom && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  disabled={busy}
                  data-testid={`provider-model-menu-${row.id}`}
                  aria-label={t("provider.modelsMoreActions")}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="end" side="bottom" sideOffset={4}>
              <AppDropdownMenuItem
                data-testid={`provider-model-edit-${row.id}`}
                onClick={() => onEditCustom(row.id)}
                className="gap-2"
              >
                <Pencil className="size-3.5" />
                <span>{t("provider.modelsEditAction")}</span>
              </AppDropdownMenuItem>
              <AppDropdownMenuItem
                data-testid={`provider-model-delete-${row.id}`}
                onClick={() => onDeleteCustom(row.id)}
                className="gap-2 text-destructive-surface-foreground focus:text-destructive-surface-foreground"
              >
                <Trash2 className="size-3.5" />
                <span>{t("provider.modelsDeleteAction")}</span>
              </AppDropdownMenuItem>
            </AppDropdownMenuContent>
          </DropdownMenu>
        )}

        <Pressable
          type="button"
          disabled={busy}
          data-testid={`provider-model-favorite-${row.id}`}
          aria-label={
            row.isFavorite
              ? t("provider.modelsUnfavoriteAria", { name: row.displayName })
              : t("provider.modelsFavoriteAria", { name: row.displayName })
          }
          aria-pressed={row.isFavorite}
          onClick={() => onToggleFavorite(row.id, !row.isFavorite)}
          className={cn(
            "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-surface-hover hover:text-foreground",
            row.isFavorite && "text-foreground",
          )}
        >
          <Star className={cn("size-3.5", row.isFavorite && "fill-current")} />
        </Pressable>

        <ToggleSwitch
          checked={!row.isHidden}
          disabled={busy}
          ariaLabel={t("provider.modelsShowInPickerAria", {
            name: row.displayName,
          })}
          testId={`provider-model-visible-${row.id}`}
          onCheckedChange={(checked) => onToggleVisible(row.id, checked)}
        />
      </div>
    </div>
  );
}
