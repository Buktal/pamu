/**
 * Composer-docked execution plan status capsule and top popover.
 * Hidden when a thread has no plan, collapses text on narrow panes while keeping icon + tabular count,
 * and automatically scrolls to the active in_progress step whenever opened.
 */

import type { ExecutionPlan } from "@pamu/contracts";
import { cn } from "cn";
import { ArrowRight, CheckCircle2, Circle, ListTodo } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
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
  inline?: boolean;
}

// Docks the thread execution plan status pill directly above the composer with a top checklist popover.
export function ExecutionPlanCapsule({
  plan,
  inline = false,
}: ExecutionPlanCapsuleProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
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

  const capsulePopover = (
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
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border-[0.5px] border-border bg-input/90 px-3 text-sm text-foreground backdrop-blur-md transition-colors hover:border-border-hover hover:bg-surface-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
        }
      >
        {summary.allCompleted ? (
          <CheckCircle2 className="size-3.5 shrink-0 text-success" />
        ) : (
          <ListTodo className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="font-medium @max-[560px]/plan-dock:hidden">
          {statusText}
        </span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {`${summary.completedCount}/${summary.totalCount}`}
        </span>
      </PopoverTrigger>

      <AppPopoverContent
        side="top"
        align="center"
        sideOffset={8}
        data-testid="execution-plan-popover"
        className="w-80 max-w-[calc(100vw-2rem)] gap-1.5 p-2.5 shadow-composer-soft"
      >
        <div className="flex items-center justify-between gap-2 px-1.5 pb-1">
          <span className="text-sm font-medium text-foreground">
            {t("thread.planPopoverTitle")}
          </span>
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {`${summary.completedCount}/${summary.totalCount}`}
          </span>
        </div>

        {plan.explanation && (
          <p className="m-0 px-1.5 pb-1 text-xs text-muted-foreground">
            {plan.explanation}
          </p>
        )}

        <ul className="m-0 flex max-h-72 list-none flex-col gap-0.5 overflow-y-auto p-0">
          {plan.steps.map((step) => {
            const isActive = step.id === summary.activeStepId;
            return (
              <li
                key={step.id}
                ref={isActive ? activeStepRef : undefined}
                data-step-status={step.status}
                className={cn(
                  "flex items-start gap-2.5 rounded-lg px-2 py-1.5",
                  step.status === "in_progress" && "bg-surface",
                )}
              >
                {step.status === "completed" ? (
                  <CheckCircle2 className="mt-0.5 size-3.5 shrink-0 text-success" />
                ) : step.status === "in_progress" ? (
                  <ArrowRight className="mt-0.5 size-3.5 shrink-0 text-foreground" />
                ) : (
                  <Circle className="mt-0.5 size-3.5 shrink-0 text-subtle-foreground" />
                )}
                <span
                  className={cn(
                    "min-w-0 flex-1 text-sm break-words",
                    step.status === "completed" &&
                      "text-muted-foreground line-through",
                    step.status === "in_progress" &&
                      "font-medium text-foreground",
                    step.status === "pending" && "text-muted-foreground",
                  )}
                >
                  {step.content}
                </span>
              </li>
            );
          })}
        </ul>
      </AppPopoverContent>
    </Popover>
  );

  if (inline) {
    return capsulePopover;
  }

  return (
    <div
      data-testid="execution-plan-dock"
      className="@container/plan-dock shrink-0 px-6 pb-2"
    >
      <div className="mx-auto flex w-full max-w-6xl justify-center">
        {capsulePopover}
      </div>
    </div>
  );
}
