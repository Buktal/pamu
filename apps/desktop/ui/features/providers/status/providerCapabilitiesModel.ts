/**
 * Pure capability matrix model translating Rust-declared and live-negotiated ProviderCapabilities
 * into all 23 honest capability rows rendered in Settings -> Providers and enforced in the composer.
 * Re-exports authoritative baseline capability tables from `@/lib/providerDescriptors`.
 */
import type { ProviderCapabilities, ProviderKind } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";
import { formatByteSize } from "@/lib/format";
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  getDefaultProviderCapabilities,
} from "@/lib/providerDescriptors";

export { DEFAULT_PROVIDER_CAPABILITIES, getDefaultProviderCapabilities };

export type CapabilitySupportState =
  | "supported"
  | "unsupported"
  | "negotiated-pending";

export interface CapabilityMatrixItem {
  key: keyof ProviderCapabilities;
  labelKey: TranslationKey;
  state: CapabilitySupportState;
  valueLabel: string | null;
}

interface CapabilityRowMeta {
  labelKey: TranslationKey;
  acpDynamic: boolean;
}

const CAPABILITY_METADATA: Readonly<
  Record<keyof ProviderCapabilities, CapabilityRowMeta>
> = {
  textStreaming: { labelKey: "provider.capTextStreaming", acpDynamic: false },
  toolProgress: { labelKey: "provider.capToolProgress", acpDynamic: true },
  interrupt: { labelKey: "provider.capInterrupt", acpDynamic: false },
  approval: { labelKey: "provider.capApproval", acpDynamic: false },
  question: { labelKey: "provider.capQuestion", acpDynamic: false },
  resume: { labelKey: "provider.capResume", acpDynamic: true },
  imageInline: { labelKey: "provider.capImageInline", acpDynamic: true },
  pdfInline: { labelKey: "provider.capPdfInline", acpDynamic: false },
  maxInlineAttachmentBytes: {
    labelKey: "provider.capMaxInlineAttachmentBytes",
    acpDynamic: true,
  },
  maxInlineTotalBytes: {
    labelKey: "provider.capMaxInlineTotalBytes",
    acpDynamic: true,
  },
  modelCatalog: { labelKey: "provider.capModelCatalog", acpDynamic: true },
  slashCommands: { labelKey: "provider.capSlashCommands", acpDynamic: true },
  hotSwitchModel: { labelKey: "provider.capHotSwitchModel", acpDynamic: true },
  hotSwitchPermission: {
    labelKey: "provider.capHotSwitchPermission",
    acpDynamic: true,
  },
  compact: { labelKey: "provider.capCompact", acpDynamic: true },
  compactCustomInstructions: {
    labelKey: "provider.capCompactCustomInstructions",
    acpDynamic: true,
  },
  forkSession: { labelKey: "provider.capForkSession", acpDynamic: true },
  forkAtTurn: { labelKey: "provider.capForkAtTurn", acpDynamic: false },
  listNativeSessions: {
    labelKey: "provider.capListNativeSessions",
    acpDynamic: true,
  },
  subagents: { labelKey: "provider.capSubagents", acpDynamic: true },
  subagentCancel: { labelKey: "provider.capSubagentCancel", acpDynamic: false },
  contextUsage: { labelKey: "provider.capContextUsage", acpDynamic: false },
  dynamicCapabilities: {
    labelKey: "provider.capDynamicCapabilities",
    acpDynamic: false,
  },
};

const CAPABILITY_ROWS: readonly (CapabilityRowMeta & {
  key: keyof ProviderCapabilities;
})[] = (Object.keys(CAPABILITY_METADATA) as (keyof ProviderCapabilities)[]).map(
  (key) => ({
    key,
    ...CAPABILITY_METADATA[key],
  }),
);

// Formats optional byte-limit capability values without fractional noise on whole MiB bounds.
function formatCapabilityByteLimit(bytes: number): string {
  const isWholeMib = bytes % (1024 * 1024) === 0;
  return formatByteSize(bytes, {
    standard: "jedec",
    decimals: { B: 0, K: 0, M: isWholeMib ? 0 : 1 },
  });
}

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

// Builds all 23 honest capability matrix rows, labeling un-negotiated ACP dynamic fields accurately.
export function buildCapabilityMatrix(params: {
  providerKind: ProviderKind;
  negotiated?: ProviderCapabilities | null;
  providerBaseline?: ProviderCapabilities | null;
}): { items: CapabilityMatrixItem[]; awaitingAcpNegotiation: boolean } {
  const { capabilities, isNegotiated } = resolveEffectiveCapabilities(params);
  const awaitingAcpNegotiation = params.providerKind === "acp" && !isNegotiated;

  const items: CapabilityMatrixItem[] = CAPABILITY_ROWS.map((row) => {
    const rawValue = capabilities[row.key];
    const isNumeric = typeof rawValue === "number";
    const enabled = isNumeric ? rawValue > 0 : Boolean(rawValue);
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
      valueLabel:
        enabled && isNumeric ? formatCapabilityByteLimit(rawValue) : null,
    };
  });

  return { items, awaitingAcpNegotiation };
}
