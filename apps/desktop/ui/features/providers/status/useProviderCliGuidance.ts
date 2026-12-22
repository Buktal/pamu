/**
 * Lightweight read-only hook fetching official-channel CLI command guidance (`install` or `upgrade`)
 * for Pamu's 5 built-in providers (ADR 0001). Never executes background installers.
 */
import type { CliCommandGuidance, CliGuidanceAction } from "@pamu/contracts";
import { useEffect, useState } from "react";
import { getMarketplaceCommandGuidance } from "@/agent/marketplace";
import { isBuiltinProviderId } from "@/features/providers/providerDescriptorUi";

export interface UseProviderCliGuidanceParams {
  providerKind: string;
  installed: boolean;
}

// Loads read-only official-channel install or upgrade command guidance for a built-in provider.
export function useProviderCliGuidance({
  providerKind,
  installed,
}: UseProviderCliGuidanceParams) {
  const supportsGuidance = isBuiltinProviderId(providerKind);
  const action: CliGuidanceAction = installed ? "upgrade" : "install";
  const [guidance, setGuidance] = useState<CliCommandGuidance | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!supportsGuidance) {
      setGuidance(null);
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    void getMarketplaceCommandGuidance({ agentId: providerKind, action })
      .then((next) => {
        if (!cancelled) {
          setGuidance(next);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setGuidance(null);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [action, providerKind, supportsGuidance]);

  return {
    supportsGuidance,
    guidance,
    loading,
  };
}
