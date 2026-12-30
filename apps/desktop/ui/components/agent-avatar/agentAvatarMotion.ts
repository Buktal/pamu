/**
 * Imperative DOM animation controller for the two-eyed AgentAvatar tilted dome.
 * Drives blinks, horizontal glances, and state expressions via dataset attributes and CSS custom
 * properties with a single active timer per avatar so animations never trigger React re-renders.
 */

import { AGENT_AVATAR_SHAPE } from "./agentAvatarShape";

export type AgentFaceState =
  "idle" | "waiting" | "scanning" | "content" | "sad";

type AgentEyeExpression =
  "dots" | "pill" | "happy" | "sleepy" | "focused" | "sad" | "confused";

/** Default resting eye silhouette associated with each avatar state. */
export const BASE_AGENT_EXPRESSION: Readonly<
  Record<AgentFaceState, AgentEyeExpression>
> = {
  idle: "pill",
  waiting: "dots",
  scanning: "pill",
  content: "happy",
  sad: "sad",
};

const SPECIAL_EXPRESSIONS: Readonly<
  Record<AgentFaceState, readonly AgentEyeExpression[]>
> = {
  idle: [],
  waiting: [],
  scanning: ["focused", "confused"],
  content: [],
  sad: [],
};

// Returns a uniformly sampled duration or offset in `[min, max)`.
function randomBetween(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

// Computes the resting delay between motion cycles for a given avatar state.
function nextPauseDelay(state: AgentFaceState): number {
  switch (state) {
    case "waiting":
      return randomBetween(1500, 3000);
    case "scanning":
      return randomBetween(1000, 2000);
    case "sad":
      return randomBetween(1800, 4000);
    default:
      return randomBetween(6000, 10000);
  }
}

// Restores an avatar SVG node to its resting expression, neutral gaze offset, and idle motion.
export function resetAgentFaceDom(
  face: SVGSVGElement,
  state: AgentFaceState,
): void {
  face.dataset.expression = BASE_AGENT_EXPRESSION[state];
  face.dataset.motion = "idle";
  face.style.setProperty("--pamu-face-x", "0px");
  face.style.setProperty(
    "--pamu-face-y",
    state === "sad" ? AGENT_AVATAR_SHAPE.sadOffsetY : "0px",
  );
}

interface MotionContext {
  face: SVGSVGElement;
  state: AgentFaceState;
  schedule: (delay: number, action: () => void) => void;
  rounds: number;
  lookingLeft: boolean;
  previous: AgentEyeExpression | undefined;
}

// Transitions eye silhouettes behind a brief closed-lid morph so expression changes never snap.
function morphExpression(
  ctx: MotionContext,
  expression: AgentEyeExpression,
  onDone: () => void,
): void {
  ctx.face.dataset.motion = "morph";
  ctx.schedule(80, () => {
    ctx.face.dataset.expression = expression;
    ctx.schedule(100, () => {
      ctx.face.dataset.motion = "idle";
      onDone();
    });
  });
}

// Schedules the resting pause before re-entering the state motion loop.
function pauseMotion(ctx: MotionContext): void {
  ctx.face.dataset.motion = "idle";
  ctx.schedule(nextPauseDelay(ctx.state), () => runCycle(ctx));
}

// Occasionally triggers a secondary eye expression for scanning avatars after at least two rounds.
function maybeTriggerSpecialExpression(ctx: MotionContext): void {
  if (ctx.state === "idle") {
    pauseMotion(ctx);
    return;
  }
  ctx.rounds += 1;
  const probability = ctx.state === "scanning" ? 0.45 : 0.25;
  const poolSource = SPECIAL_EXPRESSIONS[ctx.state];
  if (
    ctx.rounds < 2 ||
    poolSource.length === 0 ||
    Math.random() >= probability
  ) {
    pauseMotion(ctx);
    return;
  }
  const filtered = poolSource.filter((item) => item !== ctx.previous);
  const choices = filtered.length > 0 ? filtered : poolSource;
  const next =
    choices[Math.floor(Math.random() * choices.length)] ?? choices[0];
  ctx.previous = next;
  ctx.rounds = 0;
  const hold =
    next === "confused" ? randomBetween(2200, 3800) : randomBetween(800, 1800);
  morphExpression(ctx, next, () => {
    ctx.schedule(hold, () => {
      morphExpression(ctx, BASE_AGENT_EXPRESSION[ctx.state], () => {
        pauseMotion(ctx);
      });
    });
  });
}

// Shifts eye gaze between center and the opposite side so glances read clearly at small sizes.
function runGlance(ctx: MotionContext): void {
  ctx.face.dataset.motion = "glance";
  ctx.lookingLeft = !ctx.lookingLeft;
  ctx.face.style.setProperty(
    "--pamu-face-x",
    ctx.lookingLeft ? AGENT_AVATAR_SHAPE.glanceOffsetX : "0px",
  );
  ctx.schedule(360, () => maybeTriggerSpecialExpression(ctx));
}

// Runs the float-and-occasional-shake sequence for sad avatars.
function runSadCycle(ctx: MotionContext): void {
  const floats = Math.random() < 0.5 ? 1 : 2;
  ctx.face.style.setProperty("--pamu-face-floats", String(floats));
  ctx.face.dataset.motion = "float";
  ctx.schedule(floats * 600, () => {
    if (Math.random() >= 0.4) {
      pauseMotion(ctx);
      return;
    }
    morphExpression(ctx, "focused", () => {
      const shakes = 3 + Math.floor(Math.random() * 3);
      ctx.face.style.setProperty("--pamu-face-shakes", String(shakes));
      ctx.face.dataset.motion = "shake";
      ctx.schedule(shakes * 90, () => {
        ctx.face.dataset.motion = "idle";
        ctx.schedule(randomBetween(500, 1000), () => {
          morphExpression(ctx, "sad", () => pauseMotion(ctx));
        });
      });
    });
  });
}

// Runs the celebratory hop-and-blink sequence for content avatars.
function runContentCycle(ctx: MotionContext): void {
  const hops = Math.random() < 0.5 ? 2 : 3;
  ctx.face.style.setProperty("--pamu-face-hops", String(hops));
  ctx.face.dataset.motion = "hop";
  ctx.schedule(hops * 240, () => {
    ctx.face.dataset.expression = "pill";
    ctx.face.dataset.motion = "idle";
    ctx.schedule(250, () => {
      const duration = randomBetween(260, 320);
      ctx.face.style.setProperty("--pamu-face-blinks", "1");
      ctx.face.style.setProperty("--pamu-face-blink-time", `${duration}ms`);
      ctx.face.dataset.motion = "blink";
      ctx.schedule(duration, () => {
        ctx.face.dataset.expression = "happy";
        pauseMotion(ctx);
      });
    });
  });
}

// Executes one animation cycle according to the avatar's current semantic state.
function runCycle(ctx: MotionContext): void {
  if (ctx.state === "waiting") {
    ctx.face.dataset.motion = "dots-wave";
    ctx.schedule(900, () => pauseMotion(ctx));
    return;
  }
  if (ctx.state === "sad") {
    runSadCycle(ctx);
    return;
  }
  if (ctx.state === "content") {
    runContentCycle(ctx);
    return;
  }
  const blinks = Math.random() < 0.5 ? 2 : 3;
  const duration =
    ctx.state === "scanning"
      ? randomBetween(200, 260)
      : randomBetween(260, 320);
  ctx.face.style.setProperty("--pamu-face-blinks", String(blinks));
  ctx.face.style.setProperty("--pamu-face-blink-time", `${duration}ms`);
  ctx.face.dataset.motion = "blink";
  ctx.schedule(duration * blinks, () => runGlance(ctx));
}

// Starts autonomous avatar eye animation; pauses when hidden, off-screen, or reduced-motion is set.
export function startAgentFaceMotion(
  face: SVGSVGElement,
  state: AgentFaceState,
): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    resetAgentFaceDom(face, state);
    return () => resetAgentFaceDom(face, state);
  }
  const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let visible = true;

  const ctx: MotionContext = {
    face,
    state,
    rounds: 0,
    lookingLeft: false,
    previous: undefined,
    schedule: (delay, action) => {
      timer = setTimeout(action, delay);
    },
  };

  const restart = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    ctx.rounds = 0;
    ctx.lookingLeft = false;
    resetAgentFaceDom(face, state);
    if (!document.hidden && !media?.matches && visible) {
      ctx.schedule(randomBetween(1200, 2800), () => runCycle(ctx));
    }
  };

  const observer =
    typeof IntersectionObserver === "undefined"
      ? undefined
      : new IntersectionObserver((entries) => {
          const next = entries[0]?.isIntersecting ?? true;
          if (next !== visible) {
            visible = next;
            restart();
          }
        });

  observer?.observe(face);
  document.addEventListener("visibilitychange", restart);
  media?.addEventListener?.("change", restart);
  restart();

  return () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    observer?.disconnect();
    document.removeEventListener("visibilitychange", restart);
    media?.removeEventListener?.("change", restart);
    resetAgentFaceDom(face, state);
  };
}
