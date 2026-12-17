/**
 * Discrete reasoning effort slider built on shadcn/Base UI Slider (`32px` container, `24px` track,
 * `28px` circular thumb) with 120ms transitions, 200ms max-tier gradient overlay, hover stop scaling,
 * `aria-disabled` focus-preserving pending lock, and bounded floating max-tier particles.
 */

import { cn } from "cn";
import { useReducedMotion } from "motion/react";
import { type CSSProperties, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { ShortcutKbd } from "@/components/FormField";
import { StatusBadge } from "@/components/StatusBadge";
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
  topPct: number;
  sizePx: number;
  durationSec: number;
  delaySec: number;
}

// Deterministic bounded particle pool rendered solely on the highest reasoning effort tier.
const MAX_TIER_PARTICLES: readonly EffortParticleSpec[] = [
  { id: 0, topPct: 24, sizePx: 3, durationSec: 2.8, delaySec: -0.2 },
  { id: 1, topPct: 68, sizePx: 2, durationSec: 3.3, delaySec: -1.1 },
  { id: 2, topPct: 40, sizePx: 3, durationSec: 2.5, delaySec: -1.8 },
  { id: 3, topPct: 76, sizePx: 2, durationSec: 3.1, delaySec: -0.6 },
  { id: 4, topPct: 30, sizePx: 2, durationSec: 2.9, delaySec: -2.2 },
  { id: 5, topPct: 58, sizePx: 3, durationSec: 3.5, delaySec: -1.5 },
  { id: 6, topPct: 46, sizePx: 2, durationSec: 2.7, delaySec: -0.9 },
  { id: 7, topPct: 22, sizePx: 2, durationSec: 3.2, delaySec: -2.6 },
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
  const clampedIndex = Math.min(Math.max(0, activeEffortIndex), maxIndex);
  const fillPercent = (clampedIndex / maxIndex) * 100;
  const isMaxTier = clampedIndex === maxIndex;
  const showParticles = isMaxTier && !disabled && !reducedMotion;

  // Resolves the closest discrete stop index from pointer X position across the track.
  const handleTrackPointerMove = (
    event: React.PointerEvent<HTMLDivElement>,
  ) => {
    if (disabled) {
      setHoveredIndex(null);
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = Math.min(
      1,
      Math.max(0, (event.clientX - rect.left) / rect.width),
    );
    setHoveredIndex(Math.round(ratio * maxIndex));
  };

  return (
    <div
      data-testid="reasoning-effort-section"
      data-disabled={disabled ? "true" : "false"}
      data-max-tier={isMaxTier ? "true" : "false"}
      className="pamu-effort-slider border-t border-border-subtle px-3 py-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span id={headingId} className="text-sm text-muted-foreground">
            {t("composer.effortHeading")}
          </span>
          <StatusBadge
            tone="neutral"
            data-testid="reasoning-effort-active-label"
            className="text-foreground"
          >
            {activeEffortLabel}
          </StatusBadge>
        </div>
        <ShortcutKbd
          data-testid="reasoning-effort-shortcut"
          className="shrink-0"
        >
          {effortShortcutLabel}
        </ShortcutKbd>
      </div>

      <div
        onPointerMove={handleTrackPointerMove}
        onPointerLeave={() => setHoveredIndex(null)}
        className="relative isolate flex h-8 w-full items-center"
      >
        {/* Visual 24px track with smooth fill, max-tier gradient overlay, and bounded floating particles. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 h-6 overflow-hidden rounded-full border border-border bg-surface"
        >
          <div
            data-testid="reasoning-effort-fill"
            data-max={isMaxTier ? "true" : "false"}
            style={{ width: `max(24px, ${fillPercent}%)` }}
            className="pamu-effort-slider-fill relative h-full overflow-hidden rounded-full"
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
                        top: `${particle.topPct}%`,
                        width: `${particle.sizePx}px`,
                        height: `${particle.sizePx}px`,
                        animationDuration: `${particle.durationSec}s`,
                        animationDelay: `${particle.delaySec}s`,
                      } as CSSProperties
                    }
                    className="pamu-effort-particle absolute inset-x-0 rounded-full bg-primary-foreground"
                  />
                ))}
              </div>
            )}
          </div>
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
            "relative z-10 h-8 w-full",
            disabled && "cursor-not-allowed",
            "[&_[data-slot=slider-track]]:h-6 [&_[data-slot=slider-track]]:bg-transparent",
            "[&_[data-slot=slider-range]]:bg-transparent",
            "[&_[data-slot=slider-thumb]]:pamu-effort-slider-thumb [&_[data-slot=slider-thumb]]:z-20 [&_[data-slot=slider-thumb]]:size-7 [&_[data-slot=slider-thumb]]:border [&_[data-slot=slider-thumb]]:border-border [&_[data-slot=slider-thumb]]:shadow-composer-soft [&_[data-slot=slider-thumb]]:ring-ring",
          )}
        />

        {/* Discrete stop ticks with 120ms hover micro-scaling. */}
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3.5 inset-y-0 z-10 flex items-center justify-between"
        >
          {effortLevels.map((level, index) => (
            <span
              key={level}
              data-filled={index <= clampedIndex ? "true" : "false"}
              data-hovered={hoveredIndex === index ? "true" : "false"}
              className="pamu-effort-slider-stop size-1 rounded-full"
            />
          ))}
        </div>
      </div>
    </div>
  );
}
