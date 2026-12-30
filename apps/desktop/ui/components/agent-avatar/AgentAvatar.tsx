/**
 * Animated two-eyed tilted-dome avatar for agent instances, model pickers, and subagents.
 * Geometry lives solely in `agentAvatarShape.ts`, body fill binds to App.css `--agent-avatar-*`
 * tokens, and only the eyes animate through DOM attributes managed by `startAgentFaceMotion`.
 */

import type { ProviderAccentColor, ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { type CSSProperties, useEffect, useRef } from "react";
import { DEFAULT_PROVIDER_ACCENT_COLOR } from "@/lib/providerDescriptors";
import {
  type AgentFaceState,
  BASE_AGENT_EXPRESSION,
  resetAgentFaceDom,
  startAgentFaceMotion,
} from "./agentAvatarMotion";
import { AGENT_AVATAR_SHAPE } from "./agentAvatarShape";

// Renders all 7 eye expression layers plus dedicated closed horizontal pills for clean blinks.
function AgentFaceEyes() {
  const pillX = [
    AGENT_AVATAR_SHAPE.leftEyeX - AGENT_AVATAR_SHAPE.pillWidth / 2,
    AGENT_AVATAR_SHAPE.rightEyeX - AGENT_AVATAR_SHAPE.pillWidth / 2,
  ] as const;
  const pillY =
    AGENT_AVATAR_SHAPE.eyeCenterY - AGENT_AVATAR_SHAPE.pillHeight / 2;
  const blinkX = [
    AGENT_AVATAR_SHAPE.leftEyeX - AGENT_AVATAR_SHAPE.blinkWidth / 2,
    AGENT_AVATAR_SHAPE.rightEyeX - AGENT_AVATAR_SHAPE.blinkWidth / 2,
  ] as const;
  const blinkY =
    AGENT_AVATAR_SHAPE.eyeCenterY - AGENT_AVATAR_SHAPE.blinkHeight / 2;

  return (
    <g className="pamu-agent-face-eyes">
      <g className="pamu-agent-face-bounce">
        <g className="pamu-agent-face-lids">
          <g data-eye-expression="dots" fill="var(--pamu-face-eye)">
            {AGENT_AVATAR_SHAPE.dotCentersX.map((cx) => (
              <circle
                key={cx}
                cx={cx}
                cy={AGENT_AVATAR_SHAPE.eyeCenterY}
                r={AGENT_AVATAR_SHAPE.dotRadius}
              />
            ))}
          </g>
          <g data-eye-expression="pill" fill="var(--pamu-face-eye)">
            {pillX.map((x) => (
              <rect
                key={x}
                x={x}
                y={pillY}
                width={AGENT_AVATAR_SHAPE.pillWidth}
                height={AGENT_AVATAR_SHAPE.pillHeight}
                rx={AGENT_AVATAR_SHAPE.pillRadius}
              />
            ))}
          </g>
          <g
            data-eye-expression="happy"
            fill="none"
            stroke="var(--pamu-face-eye)"
            strokeWidth={AGENT_AVATAR_SHAPE.happyStrokeWidth}
            strokeLinecap="round"
          >
            {AGENT_AVATAR_SHAPE.happyPaths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <g
            data-eye-expression="sleepy"
            fill="none"
            stroke="var(--pamu-face-eye)"
            strokeWidth={AGENT_AVATAR_SHAPE.sleepyStrokeWidth}
            strokeLinecap="round"
          >
            {AGENT_AVATAR_SHAPE.sleepyPaths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <g data-eye-expression="focused" fill="var(--pamu-face-eye)">
            {AGENT_AVATAR_SHAPE.focusedPaths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <g data-eye-expression="sad" fill="var(--pamu-face-eye)">
            {AGENT_AVATAR_SHAPE.sadPaths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
          <g data-eye-expression="confused" fill="var(--pamu-face-eye)">
            <rect
              x={pillX[0]}
              y={pillY + AGENT_AVATAR_SHAPE.confusedLeftOffsetY}
              width={AGENT_AVATAR_SHAPE.pillWidth}
              height={
                AGENT_AVATAR_SHAPE.pillHeight +
                AGENT_AVATAR_SHAPE.confusedLeftHeightDelta
              }
              rx={AGENT_AVATAR_SHAPE.pillRadius}
            />
            <circle
              cx={AGENT_AVATAR_SHAPE.rightEyeX}
              cy={
                AGENT_AVATAR_SHAPE.eyeCenterY +
                AGENT_AVATAR_SHAPE.confusedDotOffsetY
              }
              r={AGENT_AVATAR_SHAPE.confusedDotRadius}
            />
          </g>
        </g>
        {/* Dedicated closed horizontal pills avoid squashing rounded vertical caps during blinks. */}
        <g className="pamu-agent-face-closed" fill="var(--pamu-face-eye)">
          {blinkX.map((x) => (
            <rect
              key={x}
              x={x}
              y={blinkY}
              width={AGENT_AVATAR_SHAPE.blinkWidth}
              height={AGENT_AVATAR_SHAPE.blinkHeight}
              rx={AGENT_AVATAR_SHAPE.blinkRadius}
            />
          ))}
        </g>
      </g>
    </g>
  );
}

export type AgentAvatarBadge = "completed" | "failed" | "stopped";

// Renders a compact bottom-left SVG outcome badge outside the resting eye zone.
function AgentResultBadge({
  badge,
  strokeColor,
}: {
  badge: AgentAvatarBadge;
  strokeColor: string;
}) {
  const spec = AGENT_AVATAR_SHAPE.resultBadge;
  const fill =
    badge === "completed"
      ? "var(--success)"
      : badge === "failed"
        ? "var(--destructive-solid)"
        : "var(--subtle-foreground)";
  const foreground =
    badge === "failed"
      ? "var(--destructive-solid-foreground)"
      : "var(--background)";

  return (
    <g
      data-agent-result-badge={badge}
      data-subagent-completion-badge={badge === "completed" ? "" : undefined}
    >
      <circle
        cx={spec.centerX}
        cy={spec.centerY}
        r={spec.radius}
        fill={strokeColor}
      />
      <circle
        cx={spec.centerX}
        cy={spec.centerY}
        r={spec.radius}
        fill={fill}
        stroke={strokeColor}
        strokeWidth={spec.strokeWidth}
      />
      {badge === "completed" ? (
        <path
          d={spec.completedPath}
          fill="none"
          stroke={foreground}
          strokeWidth={spec.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : badge === "stopped" ? (
        <rect
          x={spec.stoppedRect.x}
          y={spec.stoppedRect.y}
          width={spec.stoppedRect.width}
          height={spec.stoppedRect.height}
          rx={spec.stoppedRect.rx}
          fill={foreground}
        />
      ) : (
        <g fill={foreground}>
          <rect
            x={spec.failedBar.x}
            y={spec.failedBar.y}
            width={spec.failedBar.width}
            height={spec.failedBar.height}
            rx={spec.failedBar.rx}
          />
          <circle
            cx={spec.failedDot.cx}
            cy={spec.failedDot.cy}
            r={spec.failedDot.r}
          />
        </g>
      )}
    </g>
  );
}

interface AgentAvatarProps {
  color?: ProviderAccentColor | null;
  providerKind?: ProviderKind;
  state?: AgentFaceState;
  motionPaused?: boolean;
  badge?: AgentAvatarBadge | null;
  badgeStrokeColor?: string;
  className?: string;
}

// Renders a static tilted-dome body with eye-animated layers themed via App.css `--agent-avatar-*` tokens.
export function AgentAvatar({
  color,
  providerKind,
  state = "idle",
  motionPaused = false,
  badge = null,
  badgeStrokeColor = "var(--background)",
  className,
}: AgentAvatarProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  const resolvedColor: ProviderAccentColor =
    color ??
    (providerKind ? DEFAULT_PROVIDER_ACCENT_COLOR[providerKind] : "cyan");
  // Pause glances whenever an outcome badge is mounted so the left eye stays clear of the badge stroke.
  const effectiveMotionPaused = motionPaused || badge !== null;

  useEffect(() => {
    const face = svgRef.current;
    if (!face) return;
    if (!effectiveMotionPaused) {
      return startAgentFaceMotion(face, state);
    }
    resetAgentFaceDom(face, state);
  }, [state, effectiveMotionPaused]);

  const style = {
    "--pamu-face-body": `var(--agent-avatar-${resolvedColor})`,
  } as CSSProperties;

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      viewBox={AGENT_AVATAR_SHAPE.viewBox}
      data-agent-avatar=""
      data-face-state={state}
      data-expression={BASE_AGENT_EXPRESSION[state]}
      data-motion="idle"
      style={style}
      className={cn("pamu-agent-face size-5 overflow-visible", className)}
    >
      <g transform={AGENT_AVATAR_SHAPE.bodyTransform}>
        <path
          className="pamu-agent-face-body"
          d={AGENT_AVATAR_SHAPE.bodyPath}
          fill="var(--pamu-face-body)"
        />
        <AgentFaceEyes />
      </g>
      {badge && (
        <AgentResultBadge badge={badge} strokeColor={badgeStrokeColor} />
      )}
    </svg>
  );
}
