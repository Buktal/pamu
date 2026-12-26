/**
 * Discrete reasoning effort slider built on shadcn/Base UI Slider (`32px` container, `24px` track,
 * `28px` circular thumb) with 120ms transitions, 200ms max-tier gradient overlay, hover stop scaling,
 * `aria-disabled` focus-preserving pending lock, and bounded floating max-tier particles.
 */

import { cn } from "cn";
import { clamp } from "es-toolkit";
import { useReducedMotion } from "motion/react";
import { type CSSProperties, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShortcutKbd } from "@/components/FormField";
import { Slider } from "@/components/ui/slider";

export interface ReasoningEffortSliderProps {
  effortLevels: readonly string[];
  activeEffort: string | null;
  activeEffortIndex: number;
  activeEffortLabel: string;
  effortShortcutLabel: string;
  disabled?: boolean;
  onSelectEffort: (nextEffort: string) => void;
}

interface EffortParticleSpec {
  id: number;
  topPx: number;
  sizePx: number;
  durationSec: number;
  delaySec: number;
}

// Deterministic bounded 12-particle pool rendered solely on the highest reasoning effort tier.
const MAX_TIER_PARTICLES: readonly EffortParticleSpec[] = [
  { id: 0, topPx: 4, sizePx: 3, durationSec: 2.8, delaySec: -0.2 },
  { id: 1, topPx: 16, sizePx: 2, durationSec: 3.3, delaySec: -1.1 },
  { id: 2, topPx: 9, sizePx: 4, durationSec: 2.5, delaySec: -1.8 },
  { id: 3, topPx: 18, sizePx: 2, durationSec: 3.1, delaySec: -0.6 },
  { id: 4, topPx: 6, sizePx: 2, durationSec: 2.9, delaySec: -2.2 },
  { id: 5, topPx: 14, sizePx: 3, durationSec: 3.5, delaySec: -1.5 },
  { id: 6, topPx: 11, sizePx: 2, durationSec: 2.7, delaySec: -0.9 },
  { id: 7, topPx: 3, sizePx: 2, durationSec: 3.2, delaySec: -2.6 },
  { id: 8, topPx: 15, sizePx: 3, durationSec: 2.6, delaySec: -0.4 },
  { id: 9, topPx: 8, sizePx: 2, durationSec: 3.4, delaySec: -1.9 },
  { id: 10, topPx: 17, sizePx: 3, durationSec: 2.9, delaySec: -2.4 },
  { id: 11, topPx: 5, sizePx: 2, durationSec: 3.0, delaySec: -1.3 },
];

// Renders the discrete reasoning effort slider section when the active model exposes >= 2 effort levels.
export function ReasoningEffortSlider({
  effortLevels,
  activeEffort,
  activeEffortIndex,
  activeEffortLabel,
  effortShortcutLabel,
  disabled = false,
  onSelectEffort,
}: ReasoningEffortSliderProps) {
  const { t } = useTranslation();
  const headingId = useId();
  const reducedMotion = useReducedMotion();
  const [hoveredIndex, setHoveredIndex] = useState<number | null>(null);

  const maxIndex = Math.max(1, effortLevels.length - 1);
  const clampedIndex = clamp(activeEffortIndex, 0, maxIndex);
  const fillPercent = (clampedIndex / maxIndex) * 100;
  const isMaxTier = clampedIndex === maxIndex;
  const showParticles = isMaxTier && !disabled && !reducedMotion;

  // Resolves the closest discrete stop index within 10px of its thumb-inset center.
  const handleTrackPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (disabled || event.pointerType === "touch") {
      setHoveredIndex(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const trackWidth = rect.width - 28;
    if (trackWidth <= 0) return;
    const index = clamp(
      Math.round(((event.clientX - rect.left - 14) / trackWidth) * maxIndex),
      0,
      maxIndex,
    );
    const center = rect.left + 14 + (trackWidth * index) / maxIndex;
    setHoveredIndex(Math.abs(event.clientX - center) <= 10 ? index : null);
  };

  return (
    <div
      data-testid="reasoning-effort-section"
      data-disabled={disabled ? "true" : "false"}
      data-max-tier={isMaxTier ? "true" : "false"}
      className="pamu-effort-slider px-2 py-2"
    >
      <div className="mb-1.5 flex items-center gap-2">
        <span
          id={headingId}
          className="shrink-0 text-sm text-subtle-foreground"
        >
          {t("composer.effortHeading")}
        </span>
        <span
          data-testid="reasoning-effort-active-label"
          className="min-w-0 truncate text-base text-foreground"
        >
          {activeEffortLabel}
        </span>
        <ShortcutKbd
          data-testid="reasoning-effort-shortcut"
          className="ml-auto h-4.5 shrink-0 px-1.5 font-sans text-xs font-medium text-muted-foreground"
        >
          {effortShortcutLabel}
        </ShortcutKbd>
      </div>

      <div
        onPointerMove={handleTrackPointerMove}
        onPointerLeave={() => setHoveredIndex(null)}
        className="pamu-effort-slider-control relative isolate h-8 w-full rounded-full has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring"
      >
        {/* Visual track, stop dots, and concentric thumb stacked cleanly under the transparent interactive Slider. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0"
        >
          <div className="absolute inset-x-0 top-1 h-6 overflow-hidden rounded-full bg-foreground/10">
            <div className="absolute inset-0 rounded-full border border-foreground/10" />
            <div
              data-testid="reasoning-effort-fill"
              data-max={isMaxTier ? "true" : "false"}
              style={{
                width:
                  clampedIndex > 0
                    ? `calc(14px + (100% - 28px) * ${fillPercent / 100})`
                    : 0,
              }}
              className="pamu-effort-slider-fill absolute inset-y-0 left-0 overflow-hidden rounded-l-full"
            >
              {showParticles && (
                <div
                  data-testid="reasoning-effort-particles"
                  className="pamu-effort-particles pointer-events-none absolute inset-0 overflow-hidden"
                >
                  {MAX_TIER_PARTICLES.map((particle) => (
                    <span
                      key={particle.id}
                      style={
                        {
                          top: `${particle.topPx}px`,
                          animationDuration: `${particle.durationSec}s`,
                          animationDelay: `${particle.delaySec}s`,
                        } as CSSProperties
                      }
                      className="pamu-effort-particle absolute inset-x-0"
                    >
                      <span
                        style={{
                          width: `${particle.sizePx}px`,
                          height: `${particle.sizePx}px`,
                        }}
                        className="block rounded-full bg-effort-slider-thumb"
                      />
                    </span>
                  ))}
                </div>
              )}
            </div>
          </div>

          <div className="absolute inset-x-3 inset-y-0 flex items-center justify-between">
            {effortLevels.map((level, index) => (
              <span
                key={level}
                data-filled={index <= clampedIndex ? "true" : "false"}
                data-hovered={hoveredIndex === index ? "true" : "false"}
                className="pamu-effort-slider-stop size-1 shrink-0 rounded-full"
              />
            ))}
          </div>

          <div
            data-testid="reasoning-effort-thumb"
            style={{ left: `calc((100% - 28px) * ${fillPercent / 100})` }}
            className="pamu-effort-slider-thumb absolute top-0.5 size-7 rounded-full shadow-sm"
          />
        </div>

        {/* Interactive shadcn Slider preserving keyboard accessibility and focus during `aria-disabled` waits. */}
        <Slider
          min={0}
          max={maxIndex}
          step={1}
          value={[clampedIndex]}
          aria-labelledby={headingId}
          aria-label={t("composer.effortHeading")}
          aria-valuetext={activeEffortLabel}
          aria-disabled={disabled || undefined}
          data-testid="reasoning-effort-slider"
          onValueChange={(nextValue) => {
            if (disabled) return;
            const nextIndex = Array.isArray(nextValue)
              ? nextValue[0]
              : nextValue;
            if (typeof nextIndex !== "number") return;
            const nextLevel = effortLevels[nextIndex];
            if (nextLevel && nextLevel !== activeEffort) {
              onSelectEffort(nextLevel);
            }
          }}
          className={cn(
            "pamu-effort-slider-root absolute inset-0 z-20 h-8 w-full cursor-pointer",
            disabled && "cursor-not-allowed",
            "[&>*]:h-8",
            "[&_[data-slot=slider-track]]:h-6 [&_[data-slot=slider-track]]:bg-transparent",
            "[&_[data-slot=slider-range]]:bg-transparent",
            "[&_[data-slot=slider-thumb]]:size-7 [&_[data-slot=slider-thumb]]:border-0 [&_[data-slot=slider-thumb]]:bg-transparent [&_[data-slot=slider-thumb]]:shadow-none [&_[data-slot=slider-thumb]]:ring-0 [&_[data-slot=slider-thumb]]:hover:ring-0 [&_[data-slot=slider-thumb]]:focus-visible:ring-0 [&_[data-slot=slider-thumb]]:active:ring-0",
          )}
        />
      </div>
    </div>
  );
}
