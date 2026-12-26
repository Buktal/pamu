/**
 * Capability chip strip, vision switch, and capability-clone dropdown for `CustomModelInlineEditor`.
 */

import type { CustomModelConfig } from "@pamu/contracts";
import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  CUSTOM_MODEL_EFFORT_LABELS,
  CUSTOM_MODEL_EFFORT_OPTIONS,
  copyCapabilitiesFromRow,
  type ProviderModelRowItem,
  toggleCustomModelEffort,
} from "./modelListHelpers";

export interface CustomModelCapabilityControlsProps {
  draft: CustomModelConfig;
  copySources: readonly ProviderModelRowItem[];
  saving: boolean;
  onDraftChange: (
    updater: (prev: CustomModelConfig) => CustomModelConfig,
  ) => void;
}

// Renders reasoning effort level toggles, vision support switch, and copy-capabilities menu.
export function CustomModelCapabilityControls({
  draft,
  copySources,
  saving,
  onDraftChange,
}: CustomModelCapabilityControlsProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-xs text-muted-foreground">
          {t("provider.modelsEffortLevelsLabel")}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          {CUSTOM_MODEL_EFFORT_OPTIONS.map((level) => {
            const selected = draft.effortLevels.includes(level);
            return (
              <Pressable
                key={level}
                type="button"
                disabled={saving}
                aria-pressed={selected}
                data-testid={`custom-model-effort-${level}`}
                onClick={() =>
                  onDraftChange((prev) => toggleCustomModelEffort(prev, level))
                }
                className={cn(
                  "rounded-md border px-2 py-0.5 text-xs transition-colors",
                  selected
                    ? "border-primary/60 bg-primary-surface text-primary-surface-foreground"
                    : "border-border bg-input text-muted-foreground hover:bg-hover hover:text-foreground",
                )}
              >
                {t(CUSTOM_MODEL_EFFORT_LABELS[level])}
              </Pressable>
            );
          })}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {t("provider.modelsVisionLabel")}
          </span>
          <ToggleSwitch
            checked={draft.supportsVision}
            disabled={saving}
            ariaLabel={t("provider.modelsVisionLabel")}
            testId="custom-model-vision-switch"
            onCheckedChange={(checked) =>
              onDraftChange((prev) => ({ ...prev, supportsVision: checked }))
            }
          />
        </div>

        {copySources.length > 0 && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={saving}
                  data-testid="custom-model-copy-capabilities-select"
                  className="h-7 gap-1 text-xs"
                />
              }
            >
              {t("provider.modelsCopyCapabilitiesLabel")}
              <ChevronDown data-icon="inline-end" />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="end" side="bottom" sideOffset={4}>
              {copySources.map((row) => (
                <AppDropdownMenuItem
                  key={row.id}
                  onClick={() =>
                    onDraftChange((prev) => copyCapabilitiesFromRow(prev, row))
                  }
                >
                  {row.displayName}
                </AppDropdownMenuItem>
              ))}
            </AppDropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
    </div>
  );
}
