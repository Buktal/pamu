/**
 * Active-window dual-track flame waterfall bar for the Call Trace overview header.
 * Maps model/reply spans and tool/subagent spans onto two low-noise semantic tracks
 * with 80ms HoverCard detail previews and click-to-select synchronization.
 */

import { cn } from "cn";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AppHoverCardContent,
  HoverCard,
  HoverCardTrigger,
} from "@/components/Overlays";
import type { SimpleTranslateFn } from "@/i18n";
import { formatTraceDuration } from "./traceModel";
import type {
  TraceTurnDivider,
  TraceWaterfallLayout,
  TraceWaterfallSegment,
  TraceWaterfallTrack,
} from "./traceTimelineModel";

interface TraceWaterfallBarProps {
  layout: TraceWaterfallLayout;
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}

// Selects neutral and `--chart-1..6` fills for healthy steps, reserving `destructive` strictly for anomalies.
function resolveSegmentFillClass(segment: TraceWaterfallSegment): string {
  if (segment.isAnomaly) return "bg-destructive/85 hover:bg-destructive";
  if (segment.kind === "reasoning") {
    return "bg-muted-foreground/35 hover:bg-muted-foreground/55";
  }
  if (segment.kind === "assistant_text") {
    return "bg-foreground/45 hover:bg-foreground/65";
  }
  if (segment.kind === "subagent_summary") {
    return "bg-chart-3/75 hover:bg-chart-3";
  }
  if (segment.kind === "compaction" || segment.kind === "plan_update") {
    return "bg-chart-5/75 hover:bg-chart-5";
  }
  return "bg-chart-1/75 hover:bg-chart-1";
}

// Resolves localized short label for each waterfall segment kind inside HoverCards.
function resolveSegmentTitle(
  segment: TraceWaterfallSegment,
  t: SimpleTranslateFn,
): string {
  switch (segment.kind) {
    case "reasoning":
      return t("trace.stepReasoning");
    case "assistant_text":
      return t("trace.stepAssistantText");
    case "plan_update":
      return t("trace.stepPlanUpdate");
    case "compaction":
      return t("trace.stepCompaction");
    case "failure":
      return t("trace.stepFailure");
    default:
      return segment.title;
  }
}

// Renders one horizontal lane (`model` or `execution`) with turn dividers and clickable spans.
function WaterfallLane({
  label,
  track,
  segments,
  dividers,
  selectedStepId,
  onSelectStep,
}: {
  label: string;
  track: TraceWaterfallTrack;
  segments: readonly TraceWaterfallSegment[];
  dividers: readonly TraceTurnDivider[];
  selectedStepId: string | null;
  onSelectStep: (stepId: string) => void;
}) {
  const { t } = useTranslation();
  const laneSegments = segments.filter((seg) => seg.track === track);

  return (
    <>
      <span className="whitespace-nowrap text-xs text-subtle-foreground">
        {label}
      </span>
      <div className="relative h-4 min-w-0 overflow-hidden rounded-sm bg-muted/70">
        {dividers.map((divider) => (
          <span
            key={divider.turnId}
            aria-hidden="true"
            style={{ left: `${divider.leftPercent}%` }}
            className="pointer-events-none absolute inset-y-0 w-px bg-border"
          />
        ))}
        {laneSegments.map((segment) => {
          const selected = segment.stepId === selectedStepId;
          const title = resolveSegmentTitle(segment, t);
          return (
            <HoverCard key={segment.stepId}>
              <HoverCardTrigger
                delay={80}
                render={
                  <Pressable
                    type="button"
                    aria-label={`${t("trace.timelineTurnLabel", { ordinal: segment.turnOrdinal })} · ${title} · ${formatTraceDuration(segment.durationMs)}`}
                    data-testid="trace-waterfall-segment"
                    onClick={() => onSelectStep(segment.stepId)}
                    style={{
                      left: `${segment.leftPercent}%`,
                      width: `${segment.widthPercent}%`,
                      minWidth: "3px",
                    }}
                    className={cn(
                      "absolute top-0.5 bottom-0.5 rounded-xs transition-[opacity,background-color] duration-150 ease-out motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
                      resolveSegmentFillClass(segment),
                      selected
                        ? "z-10 opacity-100 ring-1 ring-inset ring-foreground"
                        : "opacity-90 hover:opacity-100",
                    )}
                  />
                }
              />
              <AppHoverCardContent
                side="bottom"
                sideOffset={6}
                className="w-64 p-2.5"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate text-sm font-medium text-foreground">
                    {title}
                  </span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-subtle-foreground">
                    {t("trace.timelineTurnLabel", {
                      ordinal: segment.turnOrdinal,
                    })}
                  </span>
                </div>
                {segment.preview && segment.preview !== title && (
                  <p className="m-0 mt-1 truncate font-mono text-xs text-muted-foreground">
                    {segment.preview}
                  </p>
                )}
                <div className="mt-1.5 flex items-center justify-between gap-2 font-mono text-xs tabular-nums text-subtle-foreground">
                  <span>{formatTraceDuration(segment.durationMs)}</span>
                  <span>
                    {t("trace.timelineShare", {
                      percent: segment.sharePercent,
                    })}
                  </span>
                </div>
              </AppHoverCardContent>
            </HoverCard>
          );
        })}
      </div>
    </>
  );
}

// Renders the dual-track active-window waterfall strip beneath the overview summary metrics.
export function TraceWaterfallBar({
  layout,
  selectedStepId,
  onSelectStep,
}: TraceWaterfallBarProps) {
  const { t } = useTranslation();
  if (layout.segments.length === 0) return null;

  return (
    <section
      aria-label={t("trace.timelineAria")}
      data-testid="trace-waterfall-bar"
      className="mt-2.5 grid grid-cols-[max-content_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5 border-t border-border-subtle pt-2.5"
    >
      <WaterfallLane
        label={t("trace.trackModel")}
        track="model"
        segments={layout.segments}
        dividers={layout.dividers}
        selectedStepId={selectedStepId}
        onSelectStep={onSelectStep}
      />
      <WaterfallLane
        label={t("trace.trackExecution")}
        track="execution"
        segments={layout.segments}
        dividers={layout.dividers}
        selectedStepId={selectedStepId}
        onSelectStep={onSelectStep}
      />
    </section>
  );
}
