/**
 * Push-in editor and run-history detail view for creating or editing a scheduled task.
 * Hosts the injected shared prompt composer slot (`HomeHeaderControls` + `ComposerTray`),
 * structured schedule cadence picker, execution & pre-check settings, and save footer.
 */

import {
  MAX_SCHEDULED_TASK_GATE_COMMAND_CHARS,
  MAX_SCHEDULED_TASK_TITLE_CHARS,
  type ScheduledTask,
  type ScheduledTaskDestinationMode,
  type ScheduledTaskRun,
} from "@pamu/contracts";
import { AlertTriangle, ArrowLeft, Play } from "lucide-react";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { AppSelect, FormField, FormFieldLabel } from "@/components/FormField";
import {
  MultiSelectToggleGroup,
  SegmentedControl,
} from "@/components/SegmentedControl";
import { SettingsCard, SettingsRow } from "@/components/SettingsLayout";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { Input } from "@/components/ui/input";
import { ScheduleRunHistoryCard } from "./ScheduleRunHistoryCard";
import {
  buildTimezoneSelectOptions,
  formatScheduleTimestamp,
  type IntervalUnit,
  previewNextRunMs,
  type ScheduleDetailTab,
  type ScheduleEditorDraft,
  type ScheduleModeTab,
  type SchedulePromptComposerProps,
  SYSTEM_TIMEZONE_OPTION,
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

// Structured cadence picker card supporting fixed time, interval, and one-shot modes.
function ScheduleCadenceCard({
  draft,
  onChangeDraft,
}: {
  draft: ScheduleEditorDraft;
  onChangeDraft: (next: ScheduleEditorDraft) => void;
}) {
  const { t, i18n } = useTranslation();
  const nextRunMs = previewNextRunMs(draft, Date.now());
  const timezoneOptions = buildTimezoneSelectOptions(
    draft.timezone,
    t("schedules.timezoneFollowSystem"),
  );
  const weekdayOptions = WEEKDAY_KEYS.map(({ day, key }) => ({
    value: String(day),
    label: t(key),
  }));

  return (
    <SettingsCard title={t("schedules.scheduleCardTitle")} divided={false}>
      <div className="flex flex-col gap-4 p-4">
        <SegmentedControl<ScheduleModeTab>
          value={draft.mode}
          ariaLabel={t("schedules.scheduleCardTitle")}
          onValueChange={(mode) => onChangeDraft({ ...draft, mode })}
          options={[
            { value: "fixed_time", label: t("schedules.modeFixedTime") },
            { value: "interval", label: t("schedules.modeInterval") },
            { value: "once", label: t("schedules.modeOnce") },
          ]}
        />

        {draft.mode === "fixed_time" && (
          <div className="flex flex-wrap items-center gap-4">
            <label
              htmlFor="schedule-time-input"
              className="flex items-center gap-2 text-sm text-muted-foreground"
            >
              <span>{t("schedules.timeOfDayLabel")}</span>
              <Input
                id="schedule-time-input"
                type="time"
                value={draft.timeOfDay}
                aria-label={t("schedules.timeOfDayLabel")}
                onChange={(event) =>
                  onChangeDraft({ ...draft, timeOfDay: event.target.value })
                }
                className="h-8 w-32 tabular-nums"
              />
            </label>
            <AppSelect
              value={draft.timezone ?? SYSTEM_TIMEZONE_OPTION}
              ariaLabel={t("schedules.timezoneLabel")}
              triggerClassName="w-48"
              align="start"
              testId="schedule-timezone-select"
              options={timezoneOptions}
              onValueChange={(nextTz) =>
                onChangeDraft({
                  ...draft,
                  timezone: nextTz === SYSTEM_TIMEZONE_OPTION ? null : nextTz,
                })
              }
            />
            <MultiSelectToggleGroup
              values={draft.weekdays.map(String)}
              ariaLabel={t("schedules.weekdaysLabel")}
              options={weekdayOptions}
              onValuesChange={(nextDays) =>
                onChangeDraft({
                  ...draft,
                  weekdays: nextDays
                    .map((value) => Number.parseInt(value, 10))
                    .filter((day) => day >= 1 && day <= 7)
                    .sort((a, b) => a - b),
                })
              }
            />
          </div>
        )}

        {draft.mode === "interval" && (
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-sm text-muted-foreground">
              {t("schedules.intervalLabel")}
            </span>
            <Input
              type="number"
              min={1}
              step={1}
              value={draft.intervalValue}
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
              className="h-8 w-24 tabular-nums"
            />
            <AppSelect<IntervalUnit>
              value={draft.intervalUnit}
              ariaLabel={t("schedules.intervalLabel")}
              triggerClassName="w-32"
              align="start"
              onValueChange={(intervalUnit) =>
                onChangeDraft({ ...draft, intervalUnit })
              }
              options={[
                { value: "minutes", label: t("schedules.intervalUnitMinutes") },
                { value: "hours", label: t("schedules.intervalUnitHours") },
                { value: "days", label: t("schedules.intervalUnitDays") },
              ]}
            />
          </div>
        )}

        {draft.mode === "once" && (
          <div className="flex flex-wrap items-center gap-2.5">
            <span className="text-sm text-muted-foreground">
              {t("schedules.onceAtLabel")}
            </span>
            <Input
              type="datetime-local"
              value={draft.onceLocal}
              aria-label={t("schedules.onceAtLabel")}
              onChange={(event) =>
                onChangeDraft({ ...draft, onceLocal: event.target.value })
              }
              className="h-8 w-56 tabular-nums"
            />
          </div>
        )}

        <div className="border-t border-border-subtle pt-3 text-sm text-subtle-foreground tabular-nums">
          {nextRunMs !== null
            ? t("schedules.nextRunPreview", {
                time: formatScheduleTimestamp(nextRunMs, i18n.language),
              })
            : t("schedules.nextRunNone")}
        </div>
      </div>
    </SettingsCard>
  );
}

// Renders the create/edit scheduled task screen with config and run history tabs.
export function ScheduleEditorSection(props: ScheduleEditorSectionProps) {
  const { t } = useTranslation();
  const { draft, activeTask } = props;
  const heading = draft.id
    ? activeTask?.title || draft.title
    : t("schedules.newTaskTitle");

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="schedules-back-button"
            onClick={props.onBack}
            className="text-muted-foreground hover:text-foreground"
          >
            <ArrowLeft data-icon="inline-start" />
            {t("schedules.backToList")}
          </Button>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {draft.id !== null && (
            <SegmentedControl<ScheduleDetailTab>
              value={props.detailTab}
              ariaLabel={heading}
              onValueChange={props.onChangeDetailTab}
              options={[
                { value: "config", label: t("schedules.tabConfig") },
                { value: "history", label: t("schedules.tabHistory") },
              ]}
            />
          )}
          {activeTask !== null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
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
        </div>
      </div>

      <h1 className="truncate text-2xl font-semibold tracking-tight text-foreground">
        {heading}
      </h1>

      {props.detailTab === "history" && activeTask ? (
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
            onChangeDraft={props.onChangeDraft}
          />

          <SettingsCard title={t("schedules.executionCardTitle")}>
            <SettingsRow
              label={t("schedules.destinationLabel")}
              description={t("schedules.destinationDesc")}
              controlWidth="wide"
              control={
                <AppSelect<ScheduledTaskDestinationMode>
                  value={draft.destinationMode}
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
