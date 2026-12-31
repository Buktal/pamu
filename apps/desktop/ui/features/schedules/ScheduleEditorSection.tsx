/**
 * Push-in editor and run-history detail view for creating or editing a scheduled task.
 * Navigation back to the list lives in the top window strip breadcrumb (`TitleBar`),
 * keeping the stage focused on the shared prompt composer, row-divided schedule picker,
 * execution & pre-check settings, and save footer.
 */

import {
  MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS,
  MAX_SCHEDULED_TASK_TITLE_CHARS,
  type ScheduledTask,
  type ScheduledTaskDestinationMode,
  type ScheduledTaskRun,
} from "@pamu/contracts";
import { AlertTriangle, Play } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect, FormField, FormFieldLabel } from "@/components/FormField";
import {
  MultiSelectToggleGroup,
  SegmentedControl,
} from "@/components/SegmentedControl";
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
} from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { ScheduleRunHistoryCard } from "./ScheduleRunHistoryCard";
import { ScheduleTimezoneSelect } from "./ScheduleTimezoneSelect";
import {
  formatScheduleTimestamp,
  type IntervalUnit,
  normalizeIsoWeekdays,
  previewNextRunMs,
  type ScheduleDetailTab,
  type ScheduleEditorDraft,
  type SchedulePromptComposerProps,
  type ScheduleRepeatMode,
} from "./schedulesModel";

const WEEKDAY_KEYS = [
  { day: 1, key: "schedules.weekdayMon" },
  { day: 2, key: "schedules.weekdayTue" },
  { day: 3, key: "schedules.weekdayWed" },
  { day: 4, key: "schedules.weekdayThu" },
  { day: 5, key: "schedules.weekdayFri" },
  { day: 6, key: "schedules.weekdaySat" },
  { day: 7, key: "schedules.weekdaySun" },
] as const;

export interface ScheduleEditorSectionProps {
  draft: ScheduleEditorDraft;
  activeTask: ScheduledTask | null;
  editorNonce: number;
  detailTab: ScheduleDetailTab;
  runs: readonly ScheduledTaskRun[];
  runsLoading: boolean;
  formError: string | null;
  isDirty: boolean;
  saving: boolean;
  running: boolean;
  renderPromptComposer: (props: SchedulePromptComposerProps) => ReactNode;
  onChangeDraft: (next: ScheduleEditorDraft) => void;
  onDismissError: () => void;
  onChangeDetailTab: (tab: ScheduleDetailTab) => void;
  onBack: () => void;
  onSave: () => void;
  onRunNow: (task: ScheduledTask) => void;
  onOpenThread: (threadId: string, workspaceId: string) => void;
}

// Hairline-divided schedule cadence card covering repeat preset, date/days, clock time, and searchable timezone.
function ScheduleCadenceCard({
  draft,
  disabled,
  onChangeDraft,
}: {
  draft: ScheduleEditorDraft;
  disabled: boolean;
  onChangeDraft: (next: ScheduleEditorDraft) => void;
}) {
  const { t, i18n } = useTranslation();
  const weekdayOptions = WEEKDAY_KEYS.map(({ day, key }) => ({
    value: String(day),
    label: t(key),
  }));
  const isOnce = draft.repeatMode === "once";
  const isWeekly = draft.repeatMode === "weekly";
  const isInterval = draft.repeatMode === "interval";
  const clockValue = isOnce ? draft.onceTime : draft.timeOfDay;
  const nextRunMs = previewNextRunMs(draft, Date.now());

  return (
    <SettingsCard title={t("schedules.scheduleCardTitle")}>
      <SettingsRow
        label={t("schedules.repeatLabel")}
        controlWidth="auto"
        control={
          <AppSelect<ScheduleRepeatMode>
            value={draft.repeatMode}
            ariaLabel={t("schedules.repeatLabel")}
            disabled={disabled}
            testId="schedule-repeat-select"
            triggerClassName="w-48"
            onValueChange={(repeatMode) =>
              onChangeDraft({
                ...draft,
                repeatMode,
                weekdays:
                  repeatMode === "weekly" && draft.weekdays.length === 0
                    ? [1]
                    : draft.weekdays,
              })
            }
            options={[
              { value: "once", label: t("schedules.repeatOnce") },
              { value: "daily", label: t("schedules.repeatDaily") },
              { value: "weekdays", label: t("schedules.repeatWeekdays") },
              { value: "weekly", label: t("schedules.repeatWeekly") },
              { value: "interval", label: t("schedules.repeatInterval") },
            ]}
          />
        }
      />

      {isOnce && (
        <SettingsRow
          label={t("schedules.dateLabel")}
          controlWidth="auto"
          control={
            <Input
              id="schedule-date-input"
              data-testid="schedule-date-input"
              type="date"
              value={draft.onceDate}
              disabled={disabled}
              aria-label={t("schedules.dateLabel")}
              onChange={(event) =>
                onChangeDraft({ ...draft, onceDate: event.target.value })
              }
              className="h-8 w-48 rounded-lg border-input-border bg-input px-3 text-foreground tabular-nums"
            />
          }
        />
      )}

      {isWeekly && (
        <SettingsRow
          label={t("schedules.weekdaysLabel")}
          controlWidth="auto"
          control={
            <MultiSelectToggleGroup
              values={draft.weekdays.map(String)}
              ariaLabel={t("schedules.weekdaysLabel")}
              disabled={disabled}
              testId="schedule-weekdays-toggle"
              options={weekdayOptions}
              onValuesChange={(nextDays) =>
                onChangeDraft({
                  ...draft,
                  weekdays: normalizeIsoWeekdays(
                    nextDays.map((value) => Number.parseInt(value, 10)),
                  ),
                })
              }
            />
          }
        />
      )}

      {!isInterval && (
        <SettingsRow
          label={t("schedules.timeLabel")}
          controlWidth="auto"
          control={
            <Input
              id="schedule-time-input"
              data-testid="schedule-time-input"
              type="time"
              value={clockValue}
              disabled={disabled}
              aria-label={t("schedules.timeLabel")}
              onChange={(event) =>
                onChangeDraft(
                  isOnce
                    ? { ...draft, onceTime: event.target.value }
                    : { ...draft, timeOfDay: event.target.value },
                )
              }
              className="h-8 w-48 rounded-lg border-input-border bg-input px-3 text-foreground tabular-nums"
            />
          }
        />
      )}

      {!isInterval && (
        <SettingsRow
          label={t("schedules.timezoneLabel")}
          controlWidth="auto"
          control={
            <ScheduleTimezoneSelect
              timezone={draft.timezone}
              disabled={disabled}
              onChangeTimezone={(timezone) =>
                onChangeDraft({ ...draft, timezone })
              }
            />
          }
        />
      )}

      {isInterval && (
        <SettingsRow
          label={t("schedules.intervalLabel")}
          controlWidth="auto"
          control={
            <div className="flex items-center gap-2">
              <Input
                type="number"
                min={1}
                step={1}
                value={draft.intervalValue}
                disabled={disabled}
                aria-label={t("schedules.intervalLabel")}
                onChange={(event) =>
                  onChangeDraft({
                    ...draft,
                    intervalValue: Math.max(
                      1,
                      Number.parseInt(event.target.value, 10) || 1,
                    ),
                  })
                }
                className="h-8 w-24 rounded-lg px-3 tabular-nums"
              />
              <AppSelect<IntervalUnit>
                value={draft.intervalUnit}
                ariaLabel={t("schedules.intervalLabel")}
                disabled={disabled}
                triggerClassName="w-28"
                onValueChange={(intervalUnit) =>
                  onChangeDraft({ ...draft, intervalUnit })
                }
                options={[
                  {
                    value: "minutes",
                    label: t("schedules.intervalUnitMinutes"),
                  },
                  { value: "hours", label: t("schedules.intervalUnitHours") },
                  { value: "days", label: t("schedules.intervalUnitDays") },
                ]}
              />
            </div>
          }
        />
      )}

      {nextRunMs !== null && (
        <div
          data-testid="schedule-next-run-preview"
          className="px-4 py-2.5 text-xs text-subtle-foreground tabular-nums"
        >
          {t("schedules.statusNextRun", {
            time: formatScheduleTimestamp(nextRunMs, i18n.language),
          })}
        </div>
      )}
    </SettingsCard>
  );
}

// Renders the create/edit scheduled task screen with config and run history tabs.
export function ScheduleEditorSection(props: ScheduleEditorSectionProps) {
  const { t } = useTranslation();
  const { draft, activeTask } = props;
  const isHistoryView = props.detailTab === "history" && activeTask !== null;
  const heading = !draft.id
    ? t("schedules.newTaskTitle")
    : isHistoryView
      ? t("schedules.historyTitle")
      : t("schedules.editTaskTitle");

  return (
    <div className="flex flex-col gap-5">
      <SettingsPageHeader
        title={heading}
        actions={
          draft.id !== null ? (
            <>
              <SegmentedControl<ScheduleDetailTab>
                value={props.detailTab}
                ariaLabel={heading}
                onValueChange={props.onChangeDetailTab}
                options={[
                  { value: "config", label: t("schedules.tabConfig") },
                  { value: "history", label: t("schedules.tabHistory") },
                ]}
              />
              {activeTask !== null && (
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid="schedules-editor-run-now"
                  disabled={props.running}
                  onClick={() => props.onRunNow(activeTask)}
                >
                  {props.running ? (
                    <AppSpinner data-icon="inline-start" className="size-3.5" />
                  ) : (
                    <Play data-icon="inline-start" />
                  )}
                  {t("schedules.runNow")}
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      {isHistoryView ? (
        <ScheduleRunHistoryCard
          runs={props.runs}
          loading={props.runsLoading}
          workspaceId={activeTask.workspaceId}
          onOpenThread={props.onOpenThread}
        />
      ) : (
        <div className="flex flex-col gap-5">
          <FormField>
            <FormFieldLabel htmlFor="schedule-title-input">
              {t("schedules.titleLabel")}
            </FormFieldLabel>
            <Input
              id="schedule-title-input"
              data-testid="schedule-title-input"
              disabled={props.saving}
              value={draft.title}
              maxLength={MAX_SCHEDULED_TASK_TITLE_CHARS}
              placeholder={t("schedules.titlePlaceholder")}
              onChange={(event) => {
                props.onChangeDraft({ ...draft, title: event.target.value });
                if (props.formError) props.onDismissError();
              }}
              className="h-9"
            />
          </FormField>

          {props.renderPromptComposer({
            editorKey: `schedule-composer-${draft.id ?? "new"}-${props.editorNonce}`,
            isEditing: draft.id !== null,
            value: draft.composer,
            placeholder: t("schedules.composerPlaceholder"),
            ariaLabel: t("schedules.composerAriaLabel"),
            disabled: props.saving,
            errorMessage: null,
            onDismissError: props.onDismissError,
            onChange: (composer) => {
              props.onChangeDraft({ ...draft, composer });
              if (props.formError) props.onDismissError();
            },
          })}

          <ScheduleCadenceCard
            draft={draft}
            disabled={props.saving}
            onChangeDraft={(next) => {
              props.onChangeDraft(next);
              if (props.formError) props.onDismissError();
            }}
          />

          <SettingsCard title={t("schedules.executionCardTitle")}>
            <SettingsRow
              label={t("schedules.destinationLabel")}
              description={t("schedules.destinationDesc")}
              controlWidth="wide"
              control={
                <AppSelect<ScheduledTaskDestinationMode>
                  value={draft.destinationMode}
                  disabled={props.saving}
                  ariaLabel={t("schedules.destinationLabel")}
                  triggerClassName="w-64"
                  onValueChange={(destinationMode) =>
                    props.onChangeDraft({ ...draft, destinationMode })
                  }
                  options={[
                    {
                      value: "fresh_session",
                      label: t("schedules.destinationFresh"),
                    },
                    {
                      value: "new_thread",
                      label: t("schedules.destinationNew"),
                    },
                    {
                      value: "continue_thread",
                      label: t("schedules.destinationContinue"),
                    },
                  ]}
                />
              }
            />
            <SettingsRow
              label={t("schedules.gateLabel")}
              description={t("schedules.gateDesc")}
              controlWidth="input"
              control={
                <Input
                  value={draft.gateCommand}
                  disabled={props.saving}
                  maxLength={MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS}
                  placeholder={t("schedules.gatePlaceholder")}
                  aria-label={t("schedules.gateLabel")}
                  onChange={(event) =>
                    props.onChangeDraft({
                      ...draft,
                      gateCommand: event.target.value,
                    })
                  }
                  className="h-8 font-mono text-sm"
                />
              }
            />
          </SettingsCard>

          {props.formError && (
            <StatusAlert
              tone="destructive"
              icon={<AlertTriangle />}
              description={props.formError}
            />
          )}

          <div className="flex items-center justify-end gap-2 border-t border-border-subtle pt-4">
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={props.saving}
              onClick={props.onBack}
            >
              {t("schedules.cancelButton")}
            </Button>
            <Button
              type="button"
              variant="default"
              size="lg"
              data-testid="schedules-save-button"
              disabled={!props.isDirty || props.saving}
              onClick={props.onSave}
            >
              {props.saving && (
                <AppSpinner data-icon="inline-start" className="size-3.5" />
              )}
              {draft.id
                ? t("schedules.saveButton")
                : t("schedules.createSubmitButton")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
