/**
 * Pure capability matrix model translating Rust-declared and live-negotiated ProviderCapabilities
 * into the 11 honest capability rows rendered in Settings -> Providers and enforced in the composer.
 * Re-exports authoritative baseline capability tables from `@/lib/providerDrivers`.
 */
import type { ProviderCapabilities, ProviderDriverKind } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import {
  DEFAULT_DRIVER_CAPABILITIES,
  getDefaultDriverCapabilities,
} from "@/lib/providerDrivers";

export { DEFAULT_DRIVER_CAPABILITIES, getDefaultDriverCapabilities };

export type CapabilitySupportState =
  | "supported"
  | "unsupported"
  | "negotiated-pending";

export interface CapabilityMatrixItem {
  key: keyof Pick<
    ProviderCapabilities,
    | "textStreaming"
    | "toolProgress"
    | "approval"
    | "question"
    | "resume"
    | "imageInline"
    | "pdfInline"
    | "modelCatalog"
    | "slashCommands"
    | "hotSwitchModel"
    | "hotSwitchPermission"
  >;
  labelKey: TranslationKey;
  state: CapabilitySupportState;
}

const CAPABILITY_ROWS: readonly {
  key: CapabilityMatrixItem["key"];
  labelKey: TranslationKey;
  acpDynamic: boolean;
}[] = [
  {
    key: "textStreaming",
    labelKey: "provider.capTextStreaming",
    acpDynamic: false,
  },
  {
    key: "toolProgress",
    labelKey: "provider.capToolProgress",
    acpDynamic: true,
  },
  { key: "approval", labelKey: "provider.capApproval", acpDynamic: false },
  { key: "question", labelKey: "provider.capQuestion", acpDynamic: false },
  { key: "resume", labelKey: "provider.capResume", acpDynamic: true },
  {
    key: "imageInline",
    labelKey: "provider.capImageInline",
    acpDynamic: true,
  },
  { key: "pdfInline", labelKey: "provider.capPdfInline", acpDynamic: false },
  {
    key: "modelCatalog",
    labelKey: "provider.capModelCatalog",
    acpDynamic: true,
  },
  {
    key: "slashCommands",
    labelKey: "provider.capSlashCommands",
    acpDynamic: true,
  },
  {
    key: "hotSwitchModel",
    labelKey: "provider.capHotSwitchModel",
    acpDynamic: true,
  },
  {
    key: "hotSwitchPermission",
    labelKey: "provider.capHotSwitchPermission",
    acpDynamic: true,
  },
];

// Resolves effective capabilities preferring live negotiated capabilities over static driver baselines.
export function resolveEffectiveCapabilities(params: {
  driver: ProviderDriverKind;
  negotiated?: ProviderCapabilities | null;
  driverBaseline?: ProviderCapabilities | null;
}): { capabilities: ProviderCapabilities; isNegotiated: boolean } {
  if (params.negotiated) {
    return { capabilities: params.negotiated, isNegotiated: true };
  }
  return {
    capabilities:
      params.driverBaseline ?? DEFAULT_DRIVER_CAPABILITIES[params.driver],
    isNegotiated: false,
  };
}

// Builds the 11 honest capability matrix rows, labeling un-negotiated ACP dynamic fields accurately.
export function buildCapabilityMatrix(params: {
  driver: ProviderDriverKind;
  negotiated?: ProviderCapabilities | null;
  driverBaseline?: ProviderCapabilities | null;
}): { items: CapabilityMatrixItem[]; awaitingAcpNegotiation: boolean } {
  const { capabilities, isNegotiated } = resolveEffectiveCapabilities(params);
  const awaitingAcpNegotiation = params.driver === "acp" && !isNegotiated;

  const items: CapabilityMatrixItem[] = CAPABILITY_ROWS.map((row) => {
    const enabled = Boolean(capabilities[row.key]);
    let state: CapabilitySupportState;
    if (enabled) {
      state = "supported";
    } else if (awaitingAcpNegotiation && row.acpDynamic) {
      state = "negotiated-pending";
    } else {
      state = "unsupported";
    }
    return {
      key: row.key,
      labelKey: row.labelKey,
      state,
    };
  });

  return { items, awaitingAcpNegotiation };
}
