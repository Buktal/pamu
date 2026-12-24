/**
 * Renders an agent brand icon from the allowlisted official ACP Registry CDN (`https://cdn.agentclientprotocol.com/`)
 * with automatic fallback to a clean semantic monogram tile when the URL is absent, disallowed, or fails to load.
 */
import type { MarketplaceOrigin, ProviderKind } from "@pamu/contracts";
import { cn } from "cn";
import { useState } from "react";
import { resolveAccentDotClass } from "@/features/providers";
import {
  buildAgentMonogram,
  isAllowedMarketplaceIconUrl,
} from "./marketplaceModel";

export interface AgentBrandIconProps {
  name: string;
  iconUrl: string | null | undefined;
  origin: MarketplaceOrigin;
  providerKind: ProviderKind;
  size?: "md" | "lg";
  className?: string;
}

const BUILTIN_MONOGRAMS: Partial<Record<ProviderKind, string>> = {
  claude: "CC",
  codex: "CX",
  antigravity: "AG",
  opencode: "OC",
  pi: "Pi",
};

const MONOGRAM_TINTS = [
  "bg-info-surface text-info-surface-foreground",
  "bg-success-surface text-success-surface-foreground",
  "bg-warning-surface text-warning-surface-foreground",
  "bg-ref-file text-ref-file-foreground",
  "bg-ref-skill text-ref-skill-foreground",
  "bg-ref-subagent text-ref-subagent-foreground",
] as const;

const BUILTIN_TINTS: Partial<Record<ProviderKind, string>> = {
  claude: MONOGRAM_TINTS[2],
  codex: MONOGRAM_TINTS[1],
  antigravity: MONOGRAM_TINTS[0],
  opencode: MONOGRAM_TINTS[4],
  pi: MONOGRAM_TINTS[5],
};

// Computes a deterministic semantic tint class index from an agent name.
function resolveMonogramTint(
  name: string,
  origin: MarketplaceOrigin,
  providerKind: ProviderKind,
): string {
  if (origin === "builtin") {
    return BUILTIN_TINTS[providerKind] ?? MONOGRAM_TINTS[0];
  }
  let hash = 0;
  for (let i = 0; i < name.length; i += 1) {
    hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  }
  return MONOGRAM_TINTS[hash % MONOGRAM_TINTS.length] ?? MONOGRAM_TINTS[0];
}

// Displays an allowlisted official CDN icon or falls back to a calm semantic monogram tile.
export function AgentBrandIcon({
  name,
  iconUrl,
  origin,
  providerKind,
  size = "md",
  className,
}: AgentBrandIconProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const validIconUrl = isAllowedMarketplaceIconUrl(iconUrl) ? iconUrl : null;
  const showImage = Boolean(validIconUrl) && !imageFailed;
  const monogram =
    origin === "builtin"
      ? (BUILTIN_MONOGRAMS[providerKind] ?? buildAgentMonogram(name))
      : buildAgentMonogram(name);
  const tintClass = resolveMonogramTint(name, origin, providerKind);

  const boxClass = size === "lg" ? "size-12 rounded-xl" : "size-10 rounded-xl";
  const imgClass = size === "lg" ? "size-7" : "size-6";

  if (showImage && validIconUrl) {
    return (
      <div
        data-testid="marketplace-agent-icon-image"
        className={cn(
          "relative flex shrink-0 items-center justify-center overflow-hidden border border-border-subtle bg-surface",
          boxClass,
          className,
        )}
      >
        <img
          src={validIconUrl}
          alt={name}
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setImageFailed(true)}
          className={cn("object-contain", imgClass)}
        />
      </div>
    );
  }

  return (
    <div
      data-testid="marketplace-agent-icon-monogram"
      aria-hidden="true"
      className={cn(
        "relative flex shrink-0 items-center justify-center border border-border-subtle font-semibold tracking-tight select-none",
        tintClass,
        size === "lg" ? "text-base" : "text-sm",
        boxClass,
        className,
      )}
    >
      <span>{monogram}</span>
      {origin === "builtin" && (
        <span
          className={cn(
            "absolute right-1 bottom-1 size-2 rounded-full ring-2 ring-panel",
            resolveAccentDotClass(null, providerKind),
          )}
        />
      )}
    </div>
  );
}
