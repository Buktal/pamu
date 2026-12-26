/**
 * Active-window dual-track flame waterfall layout engine.
 * Compresses idle human pauses between replies into uniform visual gaps, clamps tiny spans
 * for clickability, and bounds rendered segments to `MAX_THREAD_TRACE_WATERFALL_SEGMENTS`.
 */

import { MAX_THREAD_TRACE_WATERFALL_SEGMENTS } from "@pamu/contracts";
import type { TraceStepEntry, TraceTurnGroup } from "./traceModel";

export type TraceWaterfallTrack = "model" | "execution";

export interface TraceWaterfallSegment {
  stepId: string;
  track: TraceWaterfallTrack;
  turnOrdinal: number;
  title: string;
  preview: string;
  kind: TraceStepEntry["kind"];
  status: TraceStepEntry["status"];
  isAnomaly: boolean;
  durationMs: number;
  sharePercent: number;
  leftPercent: number;
  widthPercent: number;
}

export interface TraceTurnDivider {
  turnId: string;
  ordinal: number;
  leftPercent: number;
}

export interface TraceWaterfallLayout {
  segments: TraceWaterfallSegment[];
  dividers: TraceTurnDivider[];
  totalActiveMs: number;
}

const GAP_PERCENT_PER_BOUNDARY = 1.4;
const MAX_TOTAL_GAP_PERCENT = 18;
const MIN_SEGMENT_WIDTH_PERCENT = 0.8;

// Assigns each non-prompt step to either the model track or execution track.
function classifyTrack(step: TraceStepEntry): TraceWaterfallTrack | null {
  switch (step.kind) {
    case "reasoning":
    case "assistant_text":
    case "compaction":
      return "model";
    case "tool_call":
    case "subagent_summary":
    case "failure":
    case "plan_update":
      return "execution";
    default:
      return null;
  }
}

// Caps waterfall segments cleanly, keeping all anomalies plus longest-duration steps in chronological order.
function capWaterfallSegments(
  segments: TraceWaterfallSegment[],
): TraceWaterfallSegment[] {
  if (segments.length <= MAX_THREAD_TRACE_WATERFALL_SEGMENTS) {
    return segments;
  }
  const anomalies = segments.filter((seg) => seg.isAnomaly);
  const healthy = segments
    .filter((seg) => !seg.isAnomaly)
    .sort((a, b) => b.durationMs - a.durationMs);
  const selected = [
    ...anomalies,
    ...healthy.slice(
      0,
      Math.max(0, MAX_THREAD_TRACE_WATERFALL_SEGMENTS - anomalies.length),
    ),
  ];
  return selected
    .slice(0, MAX_THREAD_TRACE_WATERFALL_SEGMENTS)
    .sort((a, b) => a.leftPercent - b.leftPercent);
}

// Computes normalized horizontal coordinates for dual-track flame segments across active replies.
export function buildTraceWaterfallLayout(
  groups: readonly TraceTurnGroup[],
): TraceWaterfallLayout {
  if (groups.length === 0) {
    return { segments: [], dividers: [], totalActiveMs: 0 };
  }

  const gapCount = Math.max(0, groups.length - 1);
  const gapPercent =
    gapCount === 0
      ? 0
      : Math.min(GAP_PERCENT_PER_BOUNDARY, MAX_TOTAL_GAP_PERCENT / gapCount);
  const usableWidth = Math.max(10, 100 - gapCount * gapPercent);

  const weights = groups.map((group) => Math.max(100, group.durationMs));
  const totalWeight = weights.reduce((sum, w) => sum + w, 0);
  const totalActiveMs = groups.reduce(
    (sum, group) => sum + Math.max(0, group.durationMs),
    0,
  );

  const segments: TraceWaterfallSegment[] = [];
  const dividers: TraceTurnDivider[] = [];
  let cursor = 0;

  groups.forEach((group, idx) => {
    const turnWeight = weights[idx] ?? 100;
    const turnWidth = (turnWeight / totalWeight) * usableWidth;
    if (idx > 0) {
      dividers.push({
        turnId: group.turn.id,
        ordinal: group.ordinal,
        leftPercent: Math.max(0, cursor - gapPercent / 2),
      });
    }

    const baseStart = group.startedAt;
    const baseSpan = Math.max(1, group.durationMs);
    for (const step of group.steps) {
      const track = classifyTrack(step);
      if (!track) continue;

      const relStart = Math.max(
        0,
        Math.min(1, (step.startedAt - baseStart) / baseSpan),
      );
      const rawRelWidth = Math.max(
        0,
        Math.min(1 - relStart, step.durationMs / baseSpan),
      );
      const width = Math.max(
        MIN_SEGMENT_WIDTH_PERCENT,
        Math.min(turnWidth, rawRelWidth * turnWidth),
      );
      const left = Math.min(
        cursor + Math.max(0, turnWidth - width),
        cursor + relStart * turnWidth,
      );
      const sharePercent =
        totalActiveMs > 0
          ? Math.min(
              100,
              Math.round((step.durationMs / totalActiveMs) * 1000) / 10,
            )
          : 0;

      segments.push({
        stepId: step.id,
        track,
        turnOrdinal: group.ordinal,
        title: step.title,
        preview: step.preview,
        kind: step.kind,
        status: step.status,
        isAnomaly: step.isAnomaly,
        durationMs: step.durationMs,
        sharePercent,
        leftPercent: left,
        widthPercent: width,
      });
    }

    cursor += turnWidth + gapPercent;
  });

  return {
    segments: capWaterfallSegments(segments),
    dividers,
    totalActiveMs,
  };
}
