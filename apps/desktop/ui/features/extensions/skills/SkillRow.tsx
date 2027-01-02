/**
 * Presentational row for one discovered skill in Settings -> Skills.
 * Keeps healthy rows minimal (monochrome icon backplate, 1–2 line summary, external editor open,
 * compact overflow actions on canonical `.agents/skills` entries, and enable toggle) and surfaces
 * a semantic warning badge strictly when shadowing or a sync conflict is present.
 */
import type { SkillEntry } from "@pamu/contracts";
import { cn } from "cn";
import {
  ExternalLink,
  MoreHorizontal,
  RefreshCw,
  Trash2,
  WandSparkles,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { StatusBadge } from "@/components/StatusBadge";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type OpenExtensionFileTarget,
  resolveExtensionFileTarget,
} from "@/features/extensions/extensionFileOpener";

export interface SkillRowProps {
  skill: SkillEntry;
  disabled: boolean;
  busy?: boolean;
  onInspect: (skill: SkillEntry) => void;
  onOpenFile: (params: OpenExtensionFileTarget) => void;
  onToggleUserSkill?: (skillName: string) => void;
  onToggleWorkspaceSkill?: (params: {
    workspaceId: string;
    skillName: string;
    enabled: boolean;
  }) => void;
  onSyncSkill?: (skill: SkillEntry) => void;
  onUninstallSkill?: (skill: SkillEntry) => void;
}

// Renders one clean two-line skill row with conditional conflict badge, editor open, overflow actions, and toggle.
export function SkillRow({
  skill,
  disabled,
  busy = false,
  onInspect,
  onOpenFile,
  onToggleUserSkill,
  onToggleWorkspaceSkill,
  onSyncSkill,
  onUninstallSkill,
}: SkillRowProps) {
  const { t } = useTranslation();
  const openTarget = resolveExtensionFileTarget({
    scope: skill.scope,
    workspaceId: skill.workspaceId,
    relativePath: skill.relativePath,
    displayPath: skill.displayPath,
  });
  const workspaceId = skill.workspaceId;
  const isCanonical = skill.canonicalSlug !== null;
  const hasSyncConflict = skill.syncConflicts.length > 0;
  const showOverflowMenu =
    isCanonical &&
    skill.scope !== "provider_native" &&
    Boolean(onSyncSkill || onUninstallSkill);

  return (
    <div
      data-testid={`skill-row-${skill.id}`}
      className="flex w-full items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover"
    >
      <Pressable
        type="button"
        data-testid={`skill-detail-trigger-${skill.id}`}
        onClick={() => onInspect(skill)}
        className="flex min-w-0 flex-1 items-center gap-3.5 rounded-lg text-left"
      >
        <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground">
          <WandSparkles className="size-4" aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span
              className={cn(
                "truncate text-base font-medium",
                skill.shadowedByWorkspace
                  ? "text-muted-foreground line-through"
                  : disabled
                    ? "text-muted-foreground"
                    : "text-foreground",
              )}
            >
              {skill.name}
            </span>
            {skill.shadowsUserGlobal && (
              <StatusBadge tone="info">
                {t("extensions.shadowsUserGlobal")}
              </StatusBadge>
            )}
            {skill.shadowedByWorkspace && (
              <StatusBadge tone="warning">
                {t("extensions.shadowedByWorkspace")}
              </StatusBadge>
            )}
            {hasSyncConflict && (
              <StatusBadge
                tone="warning"
                data-testid={`skill-conflict-badge-${skill.id}`}
              >
                {t("extensions.skills.syncConflictBadge")}
              </StatusBadge>
            )}
          </div>
          <p className="m-0 mt-0.5 truncate text-sm text-subtle-foreground">
            {skill.description || t("extensions.skills.noDescription")}
          </p>
        </div>
      </Pressable>

      <div className="flex shrink-0 items-center gap-1.5">
        {openTarget && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  data-testid={`skill-open-${skill.id}`}
                  aria-label={`${skill.name} - ${t("extensions.openInExternalApp")}`}
                  onClick={() => onOpenFile(openTarget)}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <ExternalLink className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent>
              {t("extensions.openInExternalApp")}
            </AppTooltipContent>
          </Tooltip>
        )}

        {showOverflowMenu && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-md"
                  disabled={busy}
                  aria-label={t("extensions.skills.moreActions")}
                  data-testid={`skill-more-btn-${skill.id}`}
                  className="text-muted-foreground hover:text-foreground"
                />
              }
            >
              <MoreHorizontal />
            </DropdownMenuTrigger>
            <AppDropdownMenuContent align="end" side="bottom" sideOffset={6}>
              <DropdownMenuGroup>
                {onSyncSkill && (
                  <AppDropdownMenuItem
                    data-testid={`skill-sync-btn-${skill.id}`}
                    onClick={() => onSyncSkill(skill)}
                    className="gap-2"
                  >
                    <RefreshCw className="size-3.5 text-muted-foreground" />
                    <span>
                      {hasSyncConflict
                        ? t("extensions.skills.resolveSyncConflict")
                        : t("extensions.skills.syncToAgents")}
                    </span>
                  </AppDropdownMenuItem>
                )}
              </DropdownMenuGroup>
              {onSyncSkill && onUninstallSkill && <DropdownMenuSeparator />}
              {onUninstallSkill && (
                <AppDropdownMenuItem
                  data-testid={`skill-uninstall-btn-${skill.id}`}
                  onClick={() => onUninstallSkill(skill)}
                  className="gap-2 text-destructive-surface-foreground focus:bg-destructive-surface focus:text-destructive-surface-foreground"
                >
                  <Trash2 className="size-3.5" />
                  <span>{t("extensions.skills.uninstall")}</span>
                </AppDropdownMenuItem>
              )}
            </AppDropdownMenuContent>
          </DropdownMenu>
        )}

        {skill.scope === "user_global" && onToggleUserSkill && (
          <ToggleSwitch
            testId={`skill-toggle-${skill.name}`}
            checked={!disabled}
            onCheckedChange={() => onToggleUserSkill(skill.name)}
            ariaLabel={t("extensions.toggleUserSkillLabel", {
              name: skill.name,
            })}
            className="ml-1"
          />
        )}
        {skill.scope === "workspace" &&
          onToggleWorkspaceSkill &&
          workspaceId && (
            <ToggleSwitch
              testId={`workspace-skill-toggle-${skill.name}`}
              checked={!disabled}
              onCheckedChange={(checked) =>
                onToggleWorkspaceSkill({
                  workspaceId,
                  skillName: skill.name,
                  enabled: checked,
                })
              }
              ariaLabel={t("extensions.toggleWorkspaceSkillLabel", {
                name: skill.name,
              })}
              className="ml-1"
            />
          )}
      </div>
    </div>
  );
}
