/**
 * Animated two-eyed rounded-squircle avatar for agent instances and presets.
 * Body fill binds exclusively to App.css `--agent-avatar-*` tokens while only the eyes animate
 * through DOM attributes managed by `startAgentFaceMotion`.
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

const SHAPED_EXPRESSIONS = [
  "pill",
  "happy",
  "sleepy",
  "focused",
  "sad",
  "confused",
] as const;

const EXPRESSION_PATHS: Readonly<
  Record<"happy" | "sleepy" | "focused" | "sad", readonly [string, string]>
> = {
  happy: ["M0 11 V8 A2 2 0 0 1 4 8 V11 Z", "M0 11 V8 A2 2 0 0 1 4 8 V11 Z"],
  sleepy: ["M0 8 L4 7 V9 A2 2 0 0 1 0 9 Z", "M0 7 L4 8 V9 A2 2 0 0 1 0 9 Z"],
  focused: [
    "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z",
    "M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z",
  ],
  sad: ["M0 8 L4 6 V10 A2 2 0 0 1 0 10 Z", "M0 6 L4 8 V10 A2 2 0 0 1 0 10 Z"],
};

// Renders all 7 eye expression layers plus separate closed horizontal pills for clean blinks.
function AgentFaceEyes() {
  return (
    <g className="pamu-agent-face-eyes">
      <g className="pamu-agent-face-bounce">
        <g className="pamu-agent-face-lids">
          <g data-eye-expression="dots" fill="var(--pamu-face-eye)">
            {[5, 10, 15].map((cx) => (
              <circle key={cx} cx={cx} cy={10} r={1.5} />
            ))}
          </g>
          {SHAPED_EXPRESSIONS.map((expression) => (
            <g
              key={expression}
              data-eye-expression={expression}
              fill="var(--pamu-face-eye)"
            >
              {[7, 13].map((x, index) => {
                if (expression === "pill" || expression === "confused") {
                  const isShort = expression === "confused" && index === 1;
                  return (
                    <rect
                      key={x}
                      x={x}
                      y={isShort ? 8 : 6}
                      width={4}
                      height={isShort ? 4 : 6}
                      rx={2}
                    />
                  );
                }
                const pathPair = EXPRESSION_PATHS[expression];
                return (
                  <path
                    key={x}
                    transform={`translate(${x} 0)`}
                    d={pathPair[index === 0 ? 0 : 1]}
                  />
                );
              })}
            </g>
          ))}
        </g>
        {/* Dedicated closed horizontal pills avoid squashing rounded vertical caps during blinks. */}
        <g className="pamu-agent-face-closed" fill="var(--pamu-face-eye)">
          {[7, 13].map((x) => (
            <rect key={x} x={x} y={8} width={4} height={2} rx={1} />
          ))}
        </g>
      </g>
    </g>
  );
}

export type AgentAvatarBadge = "completed" | "failed" | "stopped";

// Renders a compact bottom-left SVG outcome badge outside the eye zone so both eyes remain uncovered.
function AgentResultBadge({
  badge,
  strokeColor,
}: {
  badge: AgentAvatarBadge;
  strokeColor: string;
}) {
  const fill =
    badge === "completed"
      ? "var(--success)"
      : badge === "failed"
        ? "var(--destructive-solid)"
        : "var(--subtle-foreground)";
  const foreground =
    badge === "failed" ? "var(--destructive-foreground)" : "var(--background)";

  return (
    <g
      data-agent-result-badge={badge}
      data-subagent-completion-badge={badge === "completed" ? "" : undefined}
    >
      <circle cx={3} cy={17} r={5.5} fill={strokeColor} />
      <circle
        cx={3}
        cy={17}
        r={5.5}
        fill={fill}
        stroke={strokeColor}
        strokeWidth={1.5}
      />
      {badge === "completed" ? (
        <path
          d="m0.5 17 1.7 1.7 3.3-3.4"
          fill="none"
          stroke={foreground}
          strokeWidth={1.5}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : badge === "stopped" ? (
        <rect x={1} y={15} width={4} height={4} rx={0.5} fill={foreground} />
      ) : (
        <g fill={foreground}>
          <rect x={2.25} y={13.7} width={1.5} height={4} rx={0.75} />
          <circle cx={3} cy={19.4} r={0.8} />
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

// Renders a static-body, eye-animated squircle avatar themed via App.css `--agent-avatar-*` tokens.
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

  useEffect(() => {
    const face = svgRef.current;
    if (!face) return;
    if (!motionPaused) {
      return startAgentFaceMotion(face, state);
    }
    resetAgentFaceDom(face, state);
  }, [state, motionPaused]);

  const style = {
    "--pamu-face-body": `var(--agent-avatar-${resolvedColor})`,
  } as CSSProperties;

  return (
    <svg
      ref={svgRef}
      aria-hidden="true"
      viewBox="0 0 20 20"
      data-agent-avatar=""
      data-face-state={state}
      data-expression={BASE_AGENT_EXPRESSION[state]}
      data-motion="idle"
      style={style}
      className={cn("pamu-agent-face size-5 overflow-visible", className)}
    >
      <rect
        className="pamu-agent-face-body"
        width={20}
        height={20}
        rx={7}
        fill="var(--pamu-face-body)"
      />
      <AgentFaceEyes />
      {badge && (
        <AgentResultBadge badge={badge} strokeColor={badgeStrokeColor} />
      )}
    </svg>
  );
}
