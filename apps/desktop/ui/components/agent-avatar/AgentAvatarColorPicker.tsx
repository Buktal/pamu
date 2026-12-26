/**
 * Accessible 10-color horizontal radiogroup picker backed by Base UI `RadioGroup` and `Radio.Root`,
 * displaying live two-eyed AgentAvatar swatches with a sliding selection halo ordered warm to cool.
 */

import { Radio } from "@base-ui/react/radio";
import { RadioGroup } from "@base-ui/react/radio-group";
import type { ProviderAccentColor } from "@pamu/contracts";
import { cn } from "cn";
import { AgentAvatar } from "./AgentAvatar";

/** Warm-to-cool ordering of the 10 selectable agent avatar color presets. */
export const AGENT_AVATAR_PICKER_ORDER: readonly ProviderAccentColor[] = [
  "amber",
  "rose",
  "orange",
  "emerald",
  "cyan",
  "blue",
  "indigo",
  "violet",
  "pink",
  "slate",
] as const;

interface AgentAvatarColorPickerProps {
  value: ProviderAccentColor | null;
  onChange: (color: ProviderAccentColor) => void;
  disabled?: boolean;
  ariaLabel?: string;
  colorLabels?: Partial<Record<ProviderAccentColor, string>>;
  testIdPrefix?: string;
  className?: string;
}

// Renders a 10-color horizontal AgentAvatar RadioGroup with a sliding selection halo.
export function AgentAvatarColorPicker({
  value,
  onChange,
  disabled = false,
  ariaLabel,
  colorLabels,
  testIdPrefix,
  className,
}: AgentAvatarColorPickerProps) {
  const selectedIndex =
    value !== null ? AGENT_AVATAR_PICKER_ORDER.indexOf(value) : -1;

  return (
    <RadioGroup
      value={value ?? undefined}
      disabled={disabled}
      aria-label={ariaLabel}
      onValueChange={(next) => {
        if (next) onChange(next as ProviderAccentColor);
      }}
      className={cn(
        "relative inline-grid w-fit! self-start grid-cols-[repeat(10,1.75rem)] place-items-center rounded-xl border border-input-border bg-input p-1",
        disabled && "opacity-50",
        className,
      )}
    >
      {selectedIndex >= 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 size-7 rounded-lg border-2 border-input-border-focused bg-surface transition-[left] duration-150 ease-out"
          style={{
            left: `calc(0.25rem + ${selectedIndex} * 1.75rem)`,
          }}
        />
      )}
      {AGENT_AVATAR_PICKER_ORDER.map((color) => (
        <Radio.Root
          key={color}
          value={color}
          aria-label={colorLabels?.[color] ?? color}
          data-testid={testIdPrefix ? `${testIdPrefix}-${color}` : undefined}
          className="relative z-10 flex size-7 cursor-pointer items-center justify-center rounded-lg transition-colors outline-none hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring data-disabled:cursor-default"
        >
          <AgentAvatar
            color={color}
            state="idle"
            motionPaused={disabled}
            className="size-5"
          />
        </Radio.Root>
      ))}
    </RadioGroup>
  );
}
