/**
 * Effective capability resolution for provider instances: live negotiated ProviderCapabilities win over
 * Rust-declared static baselines, which are re-exported from `@/lib/providerDescriptors`.
 */
import type { ProviderCapabilities, ProviderKind } from "@pamu/contracts";
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  getDefaultProviderCapabilities,
} from "@/lib/providerDescriptors";

export { DEFAULT_PROVIDER_CAPABILITIES, getDefaultProviderCapabilities };

// Resolves effective capabilities preferring live negotiated capabilities over static provider baselines.
export function resolveEffectiveCapabilities(params: {
  providerKind: ProviderKind;
  negotiated?: ProviderCapabilities | null;
  providerBaseline?: ProviderCapabilities | null;
}): { capabilities: ProviderCapabilities; isNegotiated: boolean } {
  if (params.negotiated) {
    return { capabilities: params.negotiated, isNegotiated: true };
  }
  return {
    capabilities:
      params.providerBaseline ??
      DEFAULT_PROVIDER_CAPABILITIES[params.providerKind],
    isNegotiated: false,
  };
}
