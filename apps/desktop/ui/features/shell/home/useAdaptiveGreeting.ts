/**
 * Adaptive 6-period Home greeting selector with boundary timer refresh and synchronous
 * ResizeObserver single-line font-size measurement (`20–30px`) preventing mid-resize wrapping jitter.
 */

import { clamp } from "es-toolkit";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { TranslationKey } from "@/i18n";

export const GREETING_MIN_FONT_PX = 20;
export const GREETING_MAX_FONT_PX = 30;
const GREETING_BOUNDARY_HOURS = [5, 9, 12, 14, 18, 23] as const;

export type HomeGreetingKey =
  | "home.greetingEarlyMorning"
  | "home.greetingMorning"
  | "home.greetingNoon"
  | "home.greetingAfternoon"
  | "home.greetingEvening"
  | "home.greetingLateNight";

// Maps local wall-clock hour (0..23) to one of 6 time-of-day greeting keys (5/9/12/14/18/23 boundaries).
export function greetingKeyForHour(hour: number): HomeGreetingKey {
  const normalized = ((Math.floor(hour) % 24) + 24) % 24;
  if (normalized >= 5 && normalized < 9) return "home.greetingEarlyMorning";
  if (normalized >= 9 && normalized < 12) return "home.greetingMorning";
  if (normalized >= 12 && normalized < 14) return "home.greetingNoon";
  if (normalized >= 14 && normalized < 18) return "home.greetingAfternoon";
  if (normalized >= 18 && normalized < 23) return "home.greetingEvening";
  return "home.greetingLateNight";
}

// Computes milliseconds remaining until the next 6-period greeting boundary for scheduled wall-clock refreshes.
export function msUntilNextGreetingBoundary(now: Date): number {
  const currentHour = now.getHours();
  const nextBoundary =
    GREETING_BOUNDARY_HOURS.find((hour) => hour > currentHour) ?? null;
  const target = new Date(now.getTime());
  if (nextBoundary !== null) {
    target.setHours(nextBoundary, 0, 0, 0);
  } else {
    target.setDate(target.getDate() + 1);
    target.setHours(GREETING_BOUNDARY_HOURS[0], 0, 0, 0);
  }
  return Math.max(1_000, target.getTime() - now.getTime());
}

// Computes single-line fitted font size in `[minPx, maxPx]` given available container width and measured text width at `maxPx`.
export function computeAdaptiveGreetingFontSize(params: {
  containerWidth: number;
  textWidthAtMaxPx: number;
  minPx?: number;
  maxPx?: number;
}): number {
  const minPx = params.minPx ?? GREETING_MIN_FONT_PX;
  const maxPx = params.maxPx ?? GREETING_MAX_FONT_PX;
  if (
    !Number.isFinite(params.containerWidth) ||
    params.containerWidth <= 0 ||
    !Number.isFinite(params.textWidthAtMaxPx) ||
    params.textWidthAtMaxPx <= 0
  ) {
    return maxPx;
  }
  if (params.textWidthAtMaxPx <= params.containerWidth) {
    return maxPx;
  }
  const fitted = Math.floor(
    (maxPx * params.containerWidth) / params.textWidthAtMaxPx,
  );
  return clamp(fitted, minPx, maxPx);
}

let cachedMeasurementContext: CanvasRenderingContext2D | null = null;

// Lazily creates and reuses one persistent offscreen 2D canvas context for greeting text measurement.
function getMeasurementContext(): CanvasRenderingContext2D | null {
  if (typeof document === "undefined") return null;
  if (!cachedMeasurementContext) {
    cachedMeasurementContext = document
      .createElement("canvas")
      .getContext("2d");
  }
  return cachedMeasurementContext;
}

// Measures natural text width at `GREETING_MAX_FONT_PX` using a single persistent offscreen canvas.
function measureGreetingTextWidthAtMaxPx(
  element: HTMLElement,
  text: string,
): number {
  const context = getMeasurementContext();
  if (!context) return element.scrollWidth;
  const computed =
    typeof window !== "undefined" ? window.getComputedStyle(element) : null;
  const fontFamily = computed?.fontFamily || "sans-serif";
  const fontWeight = computed?.fontWeight || "500";
  context.font = `${fontWeight} ${GREETING_MAX_FONT_PX}px ${fontFamily}`;
  return context.measureText(text).width;
}

// React hook returning the live 6-period greeting key plus container/heading refs driving `--home-greeting-size`.
export function useAdaptiveGreeting(renderedText: string) {
  const [greetingKey, setGreetingKey] = useState<TranslationKey>(() =>
    greetingKeyForHour(new Date().getHours()),
  );
  const [fontSizePx, setFontSizePx] = useState<number>(GREETING_MAX_FONT_PX);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  // Refreshes the greeting automatically when wall-clock time crosses a 6-period boundary.
  useEffect(() => {
    if (typeof window === "undefined") return;
    let timer = 0;
    const schedule = () => {
      const now = new Date();
      setGreetingKey(greetingKeyForHour(now.getHours()));
      timer = window.setTimeout(schedule, msUntilNextGreetingBoundary(now));
    };
    timer = window.setTimeout(
      schedule,
      msUntilNextGreetingBoundary(new Date()),
    );
    return () => window.clearTimeout(timer);
  }, []);

  // Measures available container width synchronously on layout/resize and updates `--home-greeting-size`.
  useLayoutEffect(() => {
    const container = containerRef.current;
    const heading = headingRef.current;
    if (!container || !heading) return;

    const update = () => {
      const headingStyle =
        typeof window !== "undefined" ? window.getComputedStyle(heading) : null;
      const paddingX = headingStyle
        ? (Number.parseFloat(headingStyle.paddingLeft) || 0) +
          (Number.parseFloat(headingStyle.paddingRight) || 0)
        : 0;
      const containerWidth = Math.max(0, container.clientWidth - paddingX);
      if (containerWidth <= 0) return;
      const textWidthAtMaxPx = measureGreetingTextWidthAtMaxPx(
        heading,
        renderedText,
      );
      const nextPx = computeAdaptiveGreetingFontSize({
        containerWidth,
        textWidthAtMaxPx,
      });
      heading.style.setProperty("--home-greeting-size", `${nextPx}px`);
      setFontSizePx((prev) => (prev === nextPx ? prev : nextPx));
    };

    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(container);
    return () => observer.disconnect();
  }, [renderedText]);

  return {
    greetingKey,
    fontSizePx,
    containerRef,
    headingRef,
  };
}
