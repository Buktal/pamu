/**
 * Single-source geometric specification for Pamu's animated two-eyed AgentAvatar.
 * Swapping the mascot silhouette, eye proportions, expression paths, outcome badge geometry,
 * or glance travel requires editing only this module.
 */

interface AgentResultBadgeSpec {
  readonly centerX: number;
  readonly centerY: number;
  readonly radius: number;
  readonly strokeWidth: number;
  readonly completedPath: string;
  readonly stoppedRect: Readonly<{
    x: number;
    y: number;
    width: number;
    height: number;
    rx: number;
  }>;
  readonly failedBar: Readonly<{
    x: number;
    y: number;
    width: number;
    height: number;
    rx: number;
  }>;
  readonly failedDot: Readonly<{ cx: number; cy: number; r: number }>;
}

interface AgentAvatarShapeSpec {
  readonly viewBox: string;
  readonly bodyPath: string;
  readonly bodyTransform: string;
  readonly leftEyeX: number;
  readonly rightEyeX: number;
  readonly eyeCenterY: number;
  readonly pillWidth: number;
  readonly pillHeight: number;
  readonly pillRadius: number;
  readonly blinkWidth: number;
  readonly blinkHeight: number;
  readonly blinkRadius: number;
  readonly confusedLeftOffsetY: number;
  readonly confusedLeftHeightDelta: number;
  readonly confusedDotRadius: number;
  readonly confusedDotOffsetY: number;
  readonly dotCentersX: readonly [number, number, number];
  readonly dotRadius: number;
  readonly happyStrokeWidth: number;
  readonly happyPaths: readonly [string, string];
  readonly sleepyStrokeWidth: number;
  readonly sleepyPaths: readonly [string, string];
  readonly focusedPaths: readonly [string, string];
  readonly sadPaths: readonly [string, string];
  readonly glanceOffsetX: string;
  readonly sadOffsetY: string;
  readonly resultBadge: AgentResultBadgeSpec;
}

const LEFT_EYE_X = 7.1;
const RIGHT_EYE_X = 12.3;
const EYE_CENTER_Y = 9.1;
const EYE_MID_X = (LEFT_EYE_X + RIGHT_EYE_X) / 2;

/** Active tilted-dome mascot geometry, badge layout, and calibrated eye travel for `AgentAvatar`. */
export const AGENT_AVATAR_SHAPE: AgentAvatarShapeSpec = {
  viewBox: "0 0 20 20",
  bodyPath:
    "M 10,2.7 C 14.8,2.7 17.8,6.6 17.9,11.4 C 18.0,15.5 15.6,17.5 10,17.5 C 4.4,17.5 2.0,15.5 2.1,11.4 C 2.2,6.6 5.2,2.7 10,2.7 Z",
  // Mild 1.08 scale balances visual weight with adjacent icons while keeping resting eyes clear of the badge stroke.
  bodyTransform: "translate(10 10) scale(1.08) rotate(-6) translate(-10 -10)",
  leftEyeX: LEFT_EYE_X,
  rightEyeX: RIGHT_EYE_X,
  eyeCenterY: EYE_CENTER_Y,
  pillWidth: 1.5,
  pillHeight: 3.25,
  pillRadius: 0.75,
  blinkWidth: 2.0,
  blinkHeight: 1.05,
  blinkRadius: 0.525,
  confusedLeftOffsetY: -0.2,
  confusedLeftHeightDelta: 0.4,
  confusedDotRadius: 0.95,
  confusedDotOffsetY: 0.45,
  dotCentersX: [EYE_MID_X - 3.1, EYE_MID_X, EYE_MID_X + 3.1],
  dotRadius: 1.15,
  happyStrokeWidth: 1.65,
  happyPaths: [
    `M ${LEFT_EYE_X - 1.35},${EYE_CENTER_Y + 0.55} Q ${LEFT_EYE_X},${EYE_CENTER_Y - 1.75} ${LEFT_EYE_X + 1.35},${EYE_CENTER_Y + 0.55}`,
    `M ${RIGHT_EYE_X - 1.35},${EYE_CENTER_Y + 0.55} Q ${RIGHT_EYE_X},${EYE_CENTER_Y - 1.75} ${RIGHT_EYE_X + 1.35},${EYE_CENTER_Y + 0.55}`,
  ],
  sleepyStrokeWidth: 1.55,
  sleepyPaths: [
    `M ${LEFT_EYE_X - 1.25},${EYE_CENTER_Y + 0.05} Q ${LEFT_EYE_X},${EYE_CENTER_Y + 1.35} ${LEFT_EYE_X + 1.25},${EYE_CENTER_Y + 0.05}`,
    `M ${RIGHT_EYE_X - 1.25},${EYE_CENTER_Y + 0.05} Q ${RIGHT_EYE_X},${EYE_CENTER_Y + 1.35} ${RIGHT_EYE_X + 1.25},${EYE_CENTER_Y + 0.05}`,
  ],
  focusedPaths: [
    `M ${LEFT_EYE_X - 1.2},${EYE_CENTER_Y - 1.25} L ${LEFT_EYE_X + 1.2},${EYE_CENTER_Y - 0.15} L ${LEFT_EYE_X + 1.05},${EYE_CENTER_Y + 1.15} A 1.15,1.15 0 0 1 ${LEFT_EYE_X - 1.1},${EYE_CENTER_Y + 0.8} Z`,
    `M ${RIGHT_EYE_X + 1.2},${EYE_CENTER_Y - 1.25} L ${RIGHT_EYE_X - 1.2},${EYE_CENTER_Y - 0.15} L ${RIGHT_EYE_X - 1.05},${EYE_CENTER_Y + 1.15} A 1.15,1.15 0 0 0 ${RIGHT_EYE_X + 1.1},${EYE_CENTER_Y + 0.8} Z`,
  ],
  sadPaths: [
    `M ${LEFT_EYE_X - 1.2},${EYE_CENTER_Y - 0.1} L ${LEFT_EYE_X + 1.2},${EYE_CENTER_Y - 1.2} L ${LEFT_EYE_X + 1.1},${EYE_CENTER_Y + 1.05} A 1.15,1.15 0 0 1 ${LEFT_EYE_X - 1.1},${EYE_CENTER_Y + 1.15} Z`,
    `M ${RIGHT_EYE_X + 1.2},${EYE_CENTER_Y - 0.1} L ${RIGHT_EYE_X - 1.2},${EYE_CENTER_Y - 1.2} L ${RIGHT_EYE_X - 1.1},${EYE_CENTER_Y + 1.05} A 1.15,1.15 0 0 0 ${RIGHT_EYE_X + 1.1},${EYE_CENTER_Y + 1.15} Z`,
  ],
  glanceOffsetX: "-1.5px",
  sadOffsetY: "0.35px",
  resultBadge: {
    centerX: 3,
    centerY: 17,
    radius: 5.5,
    strokeWidth: 1.5,
    completedPath: "m0.5 17 1.7 1.7 3.3-3.4",
    stoppedRect: { x: 1, y: 15, width: 4, height: 4, rx: 0.5 },
    failedBar: { x: 2.25, y: 13.7, width: 1.5, height: 4, rx: 0.75 },
    failedDot: { cx: 3, cy: 19.4, r: 0.8 },
  },
};
