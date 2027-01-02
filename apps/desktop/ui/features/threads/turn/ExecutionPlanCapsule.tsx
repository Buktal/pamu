/**
 * Composer-docked execution plan status capsule and top popover.
 * Hidden when a thread has no plan, collapses text on narrow panes while keeping icon + tabular count,
 * and automatically scrolls to the active in_progress step whenever opened.
 */

import type { ExecutionPlan } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowRight, CheckCircle2, Circle, List, ListTodo } from "lucide-react";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { ScrollFadeViewport } from "@/components/motion";
import { AppPopoverContent } from "@/components/Overlays";
import { useStatusCapsuleOpen } from "@/components/status-capsule";
import { Popover, PopoverTrigger } from "@/components/ui/popover";

export interface ExecutionPlanSummary {
  completedCount: number;
  totalCount: number;
  allCompleted: boolean;
  activeStepIndex: number;
  activeStepId: string | null;
}

// Computes capsule progress counts and the active in_progress step to auto-scroll into view when opened.
export function summarizeExecutionPlan(
  plan: ExecutionPlan | null,
): ExecutionPlanSummary | null {
  if (!plan || plan.steps.length === 0) return null;

  let completedCount = 0;
  let activeStepIndex = -1;

  for (let index = 0; index < plan.steps.length; index += 1) {
    const step = plan.steps[index];
    if (!step) continue;
    if (step.status === "completed") {
      completedCount += 1;
    } else if (activeStepIndex === -1 && step.status === "in_progress") {
      activeStepIndex = index;
    }
  }

  const totalCount = plan.steps.length;
  const allCompleted = completedCount === totalCount;
  const activeStepId =
    activeStepIndex >= 0 ? (plan.steps[activeStepIndex]?.id ?? null) : null;

  return {
    completedCount,
    totalCount,
    allCompleted,
    activeStepIndex,
    activeStepId,
  };
}

interface ExecutionPlanCapsuleProps {
  plan: ExecutionPlan | null;
}

// Docks the thread execution plan status pill directly above the composer with a top checklist popover.
export function ExecutionPlanCapsule({ plan }: ExecutionPlanCapsuleProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useStatusCapsuleOpen("execution-plan");
  const activeStepRef = useRef<HTMLLIElement | null>(null);

  const summary = summarizeExecutionPlan(plan);

  // Scrolls the active in_progress step into view whenever the popover opens.
  useEffect(() => {
    if (!open || !summary?.activeStepId) return;
    const frame = requestAnimationFrame(() => {
      activeStepRef.current?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, summary?.activeStepId]);

  if (!plan || !summary) {
    return null;
  }

  const statusText = summary.allCompleted
    ? t("thread.planCapsuleCompleted")
    : t("thread.planCapsuleRunning");

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Pressable
            type="button"
            data-testid="execution-plan-capsule"
            aria-label={t("thread.planCapsuleAria", {
              completed: summary.completedCount,
              total: summary.totalCount,
            })}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-[0.5px] border-input-border bg-input bg-clip-border pr-2.5 pl-2 text-base text-foreground shadow-composer-soft transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        {summary.allCompleted ? (
          <CheckCircle2 className="size-4 shrink-0 text-success" />
        ) : (
          <ListTodo className="size-4 shrink-0 text-muted-foreground" />
        )}
        <span className="font-normal @max-[560px]/plan-dock:hidden">
          {statusText}
        </span>
        <span className="text-sm tabular-nums text-muted-foreground">
          {`${summary.completedCount}/${summary.totalCount}`}
        </span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="execution-plan-popover"
        className="flex max-h-[60dvh] w-80 max-w-[calc(100vw-1.5rem)] flex-col gap-1 overflow-hidden rounded-xl p-2 shadow-md"
      >
        <div className="flex items-center gap-1.5 px-2 pt-0.5 pb-1 text-xs font-medium text-muted-foreground">
          <List className="size-3.5 shrink-0" />
          <span>{t("thread.planPopoverTitle")}</span>
          <span className="ml-auto font-mono tabular-nums text-subtle-foreground">
            {`${summary.completedCount}/${summary.totalCount}`}
          </span>
        </div>

        {plan.explanation && (
          <p className="m-0 px-2 pb-1 text-sm text-muted-foreground">
            {plan.explanation}
          </p>
        )}

        <ScrollFadeViewport className="min-h-0 flex-1">
          <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
            {plan.steps.map((step) => {
              const isActive = step.id === summary.activeStepId;
              return (
                <li
                  key={step.id}
                  ref={isActive ? activeStepRef : undefined}
                  data-step-status={step.status}
                  className={cn(
                    "flex min-h-8 items-start gap-2 rounded-lg px-2 py-1.5 text-base",
                    step.status === "in_progress" && "bg-surface",
                  )}
                >
                  {step.status === "completed" ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                  ) : step.status === "in_progress" ? (
                    <ArrowRight className="mt-0.5 size-4 shrink-0 text-foreground" />
                  ) : (
                    <Circle className="mt-0.5 size-4 shrink-0 text-subtle-foreground" />
                  )}
                  <span
                    className={cn(
                      "min-w-0 flex-1 leading-snug wrap-break-word",
                      step.status === "completed"
                        ? "text-subtle-foreground line-through"
                        : "text-foreground",
                    )}
                  >
                    {step.content}
                  </span>
                </li>
              );
            })}
          </ul>
        </ScrollFadeViewport>
      </AppPopoverContent>
    </Popover>
  );
}
