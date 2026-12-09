/**
 * Renders an agent brand icon from the allowlisted official ACP Registry CDN (`https://cdn.agentclientprotocol.com/`)
 * with automatic fallback to a clean semantic monogram tile when the URL is absent, disallowed, or fails to load.
 */
import type { MarketplaceOrigin, ProviderDriverKind } from "@pamu/contracts";
import { useState } from "react";
import { resolveAccentDotClass } from "@/features/providers";
import { cn } from "@/lib/utils";
import {
  buildAgentMonogram,
  isAllowedMarketplaceIconUrl,
} from "../marketplaceModel";

export interface AgentBrandIconProps {
  name: string;
  iconUrl: string | null | undefined;
  origin: MarketplaceOrigin;
  driver: ProviderDriverKind;
  size?: "md" | "lg";
  className?: string;
}

// Displays an allowlisted official CDN icon or falls back to a calm semantic monogram tile.
export function AgentBrandIcon({
  name,
  iconUrl,
  origin,
  driver,
  size = "md",
  className,
}: AgentBrandIconProps) {
  const [imageFailed, setImageFailed] = useState(false);
  const validIconUrl = isAllowedMarketplaceIconUrl(iconUrl) ? iconUrl : null;
  const showImage = Boolean(validIconUrl) && !imageFailed;
  const monogram = buildAgentMonogram(name);

  const boxClass = size === "lg" ? "size-12 rounded-xl" : "size-10 rounded-lg";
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
        "relative flex shrink-0 items-center justify-center border border-border-subtle bg-surface font-semibold tracking-tight text-foreground select-none",
        size === "lg" ? "text-ui-base" : "text-ui-sm",
        boxClass,
        className,
      )}
    >
      <span>{monogram}</span>
      {origin === "builtin" && (
        <span
          className={cn(
            "absolute right-1 bottom-1 size-2 rounded-full ring-2 ring-panel",
            resolveAccentDotClass(null, driver),
          )}
        />
      )}
    </div>
  );
}
