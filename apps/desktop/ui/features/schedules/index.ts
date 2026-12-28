/**
 * Public facade for the isolated `schedules` feature domain.
 * Exposes `SchedulesView`, enabled task count hook, locale bundle, and prompt-composer slot types.
 */

export { SchedulesView } from "./SchedulesView";
export type {
  ScheduleBreadcrumbItem,
  SchedulePromptComposerProps,
  SchedulePromptComposerValue,
} from "./schedulesModel";
export { useScheduledTasksSubscription } from "./useSchedulesQueries";
