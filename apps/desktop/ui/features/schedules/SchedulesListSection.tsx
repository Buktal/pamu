/**
 * List view section for local scheduled tasks: page header, optional close-to-tray warning,
 * single-row filter bar, grouped task rows with status dots and quick controls, and dashed
 * empty state with starter templates.
 */

import type { ScheduledTask, Workspace } from "@pamu/contracts";
import { cn } from "cn";
import type { TFunction } from "i18next";
import {
  AlertTriangle,
  Clock,
  History,
  MoreHorizontal,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppSelect,
  InputGroupAddon,
  InputGroupButton,
} from "@/components/FormField";
import {
  AppDropdownMenuContent,
  AppDropdownMenuItem,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import {
  SettingsCard,
  SettingsDashedEmptyState,
  SettingsPageHeader,
  SettingsResourceGroupHeader,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { ToggleSwitch } from "@/components/ToggleSwitch";
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { handleImeSafeSearchEscape } from "@/lib/ime";
import {
  formatScheduleSummary,
  formatScheduleTimestamp,
  SCHEDULE_TEMPLATES,
  type ScheduleDetailTab,
  type ScheduleStatusFilter,
  type ScheduleTemplateSpec,
} from "./schedulesModel";

export interface SchedulesListSectionProps {
  tasks: readonly ScheduledTask[];
  filteredTasks: readonly ScheduledTask[];
  enabledCount: number;
  workspaces: readonly Workspace[];
  loading: boolean;
  refreshing: boolean;
  showCloseToTrayWarning: boolean;
  searchQuery: string;
  workspaceFilter: string;
  statusFilter: ScheduleStatusFilter;
  runningTaskId: string | null;
  togglingTaskIds?: ReadonlySet<string>;
  onSearchChange: (value: string) => void;
  onWorkspaceFilterChange: (value: string) => void;
  onStatusFilterChange: (value: ScheduleStatusFilter) => void;
  onRefresh: () => void;
  onCreate: () => void;
  onCreateFromTemplate: (template: ScheduleTemplateSpec) => void;
  onEdit: (task: ScheduledTask, tab?: ScheduleDetailTab) => void;
  onToggle: (task: ScheduledTask, enabled: boolean) => void;
  onRunNow: (task: ScheduledTask) => void;
  onRequestDelete: (task: ScheduledTask) => void;
  onEnableCloseToTray: () => void;
}

// Resolves status dot tone and secondary metadata line for one scheduled task row.
function resolveTaskRowMeta(
  task: ScheduledTask,
  locale: string,
  t: TFunction,
): { dotClass: string; statusText: string } {
  if (task.lastRunStatus === "running") {
    return { dotClass: "bg-info", statusText: t("schedules.statusRunning") };
  }
  if (task.lifecycleStatus === "completed") {
    return {
      dotClass: "bg-muted-foreground/40",
      statusText: t("schedules.statusCompleted"),
    };
  }
  if (!task.enabled) {
    return {
      dotClass: "bg-muted-foreground/40",
      statusText: t("schedules.statusPaused"),
    };
  }
  if (task.lastRunStatus === "failed") {
    return {
      dotClass: "bg-destructive",
      statusText: t("schedules.statusLastFailed", {
        reason: task.lastRunErrorMessage || t("schedules.runStatusFailed"),
      }),
    };
  }
  if (task.lastRunStatus === "skipped") {
    return {
      dotClass: "bg-warning",
      statusText: task.lastRunErrorMessage || t("schedules.statusLastSkipped"),
    };
  }
  if (task.nextRunAt !== null) {
    return {
      dotClass: "bg-success",
      statusText: t("schedules.statusNextRun", {
        time: formatScheduleTimestamp(task.nextRunAt, locale),
      }),
    };
  }
  return { dotClass: "bg-success", statusText: t("schedules.nextRunNone") };
}

// Renders one flat row inside the scheduled tasks SettingsCard.
const ScheduleTaskRow = memo(function ScheduleTaskRow({
  task,
  running,
  toggling,
  onEdit,
  onToggle,
  onRunNow,
  onRequestDelete,
}: {
  task: ScheduledTask;
  running: boolean;
  toggling: boolean;
  onEdit: (task: ScheduledTask, tab?: ScheduleDetailTab) => void;
  onToggle: (task: ScheduledTask, enabled: boolean) => void;
  onRunNow: (task: ScheduledTask) => void;
  onRequestDelete: (task: ScheduledTask) => void;
}) {
  const { t, i18n } = useTranslation();
  const meta = resolveTaskRowMeta(task, i18n.language, t);
  const summary = formatScheduleSummary(task.schedule, i18n.language, t);

  return (
    <div
      data-testid="schedule-task-row"
      data-task-id={task.id}
      className="flex min-w-0 items-center justify-between gap-3 px-4 py-3 transition-colors hover:bg-hover/40"
    >
      <Pressable
        type="button"
        onClick={() => onEdit(task, "config")}
        className="flex min-w-0 flex-1 items-center gap-3 rounded-lg text-left"
      >
        <span className="relative flex size-9 shrink-0 items-center justify-center rounded-xl bg-background text-muted-foreground">
          <Clock className="size-4" />
          <span
            aria-hidden="true"
            className={cn(
              "absolute -right-0.5 -bottom-0.5 size-2.5 rounded-full ring-2 ring-card",
              meta.dotClass,
            )}
          />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-base font-medium text-foreground">
            {task.title}
          </span>
          <span className="mt-0.5 block truncate text-sm text-subtle-foreground tabular-nums">
            {task.workspaceName} · {summary} · {meta.statusText}
          </span>
        </span>
      </Pressable>

      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          type="button"
          variant="ghost"
          size="icon-md"
          data-testid="schedule-run-now-button"
          aria-label={t("schedules.runNow")}
          disabled={running}
          onClick={() => onRunNow(task)}
          className="text-muted-foreground hover:text-foreground"
        >
          {running ? <AppSpinner className="size-3.5" /> : <Play />}
        </Button>

        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-md"
                data-testid="schedule-row-menu-button"
                aria-label={`${task.title} · ${t("extensions.mcp.moreActions")}`}
                className="text-muted-foreground hover:text-foreground"
              />
            }
          >
            <MoreHorizontal />
          </DropdownMenuTrigger>
          <AppDropdownMenuContent align="end" side="bottom" sideOffset={4}>
            <AppDropdownMenuItem onClick={() => onEdit(task, "config")}>
              <Pencil className="mr-2 size-3.5 text-muted-foreground" />
              {t("schedules.editAction")}
            </AppDropdownMenuItem>
            <AppDropdownMenuItem onClick={() => onEdit(task, "history")}>
              <History className="mr-2 size-3.5 text-muted-foreground" />
              {t("schedules.historyAction")}
            </AppDropdownMenuItem>
            <DropdownMenuSeparator className="my-1 bg-border-subtle" />
            <AppDropdownMenuItem
              data-testid="schedule-delete-menu-item"
              onClick={() => onRequestDelete(task)}
              className="text-destructive-surface-foreground focus:text-destructive-surface-foreground"
            >
              <Trash2 className="mr-2 size-3.5" />
              {t("schedules.deleteAction")}
            </AppDropdownMenuItem>
          </AppDropdownMenuContent>
        </DropdownMenu>

        <ToggleSwitch
          testId="schedule-toggle-switch"
          checked={task.enabled}
          disabled={toggling}
          ariaLabel={task.title}
          onCheckedChange={(checked) => onToggle(task, checked)}
        />
      </div>
    </div>
  );
});

// Renders the scheduled tasks list, filter bar, close-to-tray banner, or starter templates empty state.
export function SchedulesListSection(props: SchedulesListSectionProps) {
  const { t } = useTranslation();
  const hasTasks = props.tasks.length > 0;
  const workspaceOptions = [
    { value: "all", label: t("schedules.allWorkspaces") },
    ...props.workspaces.map((ws) => ({ value: ws.id, label: ws.name })),
  ];

  return (
    <div className="flex flex-col gap-6">
      <SettingsPageHeader title={t("schedules.pageTitle")} />

      {props.showCloseToTrayWarning && (
        <StatusAlert
          data-testid="schedules-tray-warning"
          tone="warning"
          icon={<AlertTriangle />}
          description={t("schedules.closeToTrayWarning", {
            count: props.enabledCount,
          })}
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={props.onEnableCloseToTray}
            >
              {t("schedules.enableCloseToTray")}
            </Button>
          }
        />
      )}

      {hasTasks && (
        <div className="flex flex-wrap items-center gap-2.5">
          <AppInputGroup className="min-w-48 flex-1">
            <InputGroupAddon align="inline-start">
              <Search className="size-3.5 text-subtle-foreground" />
            </InputGroupAddon>
            <AppInputGroupInput
              value={props.searchQuery}
              aria-label={t("schedules.searchLabel")}
              placeholder={t("schedules.searchPlaceholder")}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => props.onSearchChange(event.target.value)}
              onKeyDown={(event) =>
                handleImeSafeSearchEscape(event, props.searchQuery, () =>
                  props.onSearchChange(""),
                )
              }
            />
            {props.searchQuery && (
              <InputGroupAddon align="inline-end">
                <InputGroupButton
                  aria-label={t("sidebar.clearSearch")}
                  size="icon-xs"
                  onClick={() => props.onSearchChange("")}
                >
                  <X />
                </InputGroupButton>
              </InputGroupAddon>
            )}
          </AppInputGroup>

          {props.workspaces.length > 1 && (
            <AppSelect
              value={props.workspaceFilter}
              ariaLabel={t("schedules.allWorkspaces")}
              options={workspaceOptions}
              onValueChange={props.onWorkspaceFilterChange}
              triggerClassName="w-44"
            />
          )}

          <SegmentedControl<ScheduleStatusFilter>
            value={props.statusFilter}
            ariaLabel={t("schedules.pageTitle")}
            onValueChange={props.onStatusFilterChange}
            options={[
              { value: "all", label: t("schedules.filterAll") },
              { value: "active", label: t("schedules.filterActive") },
              { value: "paused", label: t("schedules.filterPaused") },
            ]}
          />
        </div>
      )}

      {props.loading ? (
        <SettingsCard
          divided={false}
          className="items-center justify-center py-12"
        >
          <AppSpinner className="size-4 text-muted-foreground" />
        </SettingsCard>
      ) : !hasTasks ? (
        <div className="flex flex-col gap-5">
          <SettingsDashedEmptyState
            testId="schedules-empty-state"
            title={t("schedules.emptyTitle")}
            action={
              <Button
                type="button"
                variant="default"
                size="lg"
                data-testid="schedules-empty-create-button"
                onClick={props.onCreate}
              >
                <Plus data-icon="inline-start" />
                {t("schedules.createPrimaryButton")}
              </Button>
            }
          />

          <div className="flex flex-col gap-3">
            <SettingsResourceGroupHeader
              title={t("schedules.templatesHeading")}
            />
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {SCHEDULE_TEMPLATES.map((tpl) => (
                <Pressable
                  key={tpl.id}
                  type="button"
                  data-testid={`schedule-template-${tpl.id}`}
                  onClick={() => props.onCreateFromTemplate(tpl)}
                  className="flex flex-col items-start gap-1 rounded-xl border border-border bg-card p-3.5 text-left hover:border-border-hover hover:bg-hover"
                >
                  <span className="text-base font-medium text-foreground">
                    {t(tpl.titleKey)}
                  </span>
                  <span className="text-sm text-subtle-foreground">
                    {t(tpl.descKey)}
                  </span>
                </Pressable>
              ))}
            </div>
          </div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          <SettingsResourceGroupHeader
            title={t("schedules.listHeading")}
            count={props.filteredTasks.length}
            actions={
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="icon-lg"
                  aria-label={t("schedules.refresh")}
                  disabled={props.refreshing}
                  onClick={props.onRefresh}
                >
                  <RefreshCw
                    className={cn(
                      props.refreshing &&
                        "animate-spin motion-reduce:animate-none",
                    )}
                  />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid="schedules-create-button"
                  onClick={props.onCreate}
                >
                  <Plus data-icon="inline-start" />
                  {t("schedules.createButton")}
                </Button>
              </>
            }
          />
          {props.filteredTasks.length === 0 ? (
            <SettingsDashedEmptyState
              testId="schedules-search-empty"
              title={t("schedules.emptySearchTitle")}
              description={t("schedules.emptySearchDescription")}
              action={
                (props.searchQuery.trim().length > 0 ||
                  props.workspaceFilter !== "all" ||
                  props.statusFilter !== "all") && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    data-testid="schedules-clear-filters"
                    onClick={() => {
                      props.onSearchChange("");
                      props.onWorkspaceFilterChange("all");
                      props.onStatusFilterChange("all");
                    }}
                  >
                    {t("archive.clearFiltersAction")}
                  </Button>
                )
              }
            />
          ) : (
            <SettingsCard testId="schedules-list-card">
              {props.filteredTasks.map((task) => (
                <ScheduleTaskRow
                  key={task.id}
                  task={task}
                  running={
                    props.runningTaskId === task.id ||
                    task.lastRunStatus === "running"
                  }
                  toggling={props.togglingTaskIds?.has(task.id) ?? false}
                  onEdit={props.onEdit}
                  onToggle={props.onToggle}
                  onRunNow={props.onRunNow}
                  onRequestDelete={props.onRequestDelete}
                />
              ))}
            </SettingsCard>
          )}
        </div>
      )}
    </div>
  );
}
