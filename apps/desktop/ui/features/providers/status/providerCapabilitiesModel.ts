/**
 * Pure capability matrix model translating Rust-declared and live-negotiated ProviderCapabilities
 * into the 11 honest capability rows rendered in Settings -> Providers and enforced in the composer.
 * Mirrors Rust adapter capability declarations in `core/adapters/{claude,codex,acp,opencode,pi}`.
 */
import type { ProviderCapabilities, ProviderDriverKind } from "@pamu/contracts";
import type { TranslationKey } from "@/i18n";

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

/** Authoritative fallback capability baselines mirroring the 6 Rust adapters in `core/adapters/`. */
export const DEFAULT_DRIVER_CAPABILITIES: Readonly<
  Record<ProviderDriverKind, ProviderCapabilities>
> = {
  claude: {
    textStreaming: true,
    toolProgress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    imageInline: true,
    pdfInline: true,
    maxInlineAttachmentBytes: 28 * 1024 * 1024,
    maxInlineTotalBytes: 28 * 1024 * 1024,
    modelCatalog: true,
    slashCommands: true,
    hotSwitchModel: true,
    hotSwitchPermission: true,
    compact: true,
    compactCustomInstructions: true,
    forkSession: true,
    forkAtTurn: true,
    listNativeSessions: true,
    subagents: true,
    subagentCancel: true,
    injectHistory: false,
    contextUsage: true,
    dynamicCapabilities: false,
  },
  codex: {
    textStreaming: true,
    toolProgress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    imageInline: true,
    pdfInline: false,
    maxInlineAttachmentBytes: 20 * 1024 * 1024,
    maxInlineTotalBytes: 50 * 1024 * 1024,
    modelCatalog: true,
    slashCommands: false,
    hotSwitchModel: true,
    hotSwitchPermission: true,
    compact: true,
    compactCustomInstructions: false,
    forkSession: true,
    forkAtTurn: true,
    listNativeSessions: true,
    subagents: true,
    subagentCancel: true,
    injectHistory: true,
    contextUsage: true,
    dynamicCapabilities: false,
  },
  antigravity: {
    textStreaming: true,
    toolProgress: true,
    interrupt: true,
    approval: true,
    question: false,
    resume: true,
    imageInline: true,
    pdfInline: false,
    maxInlineAttachmentBytes: 20 * 1024 * 1024,
    maxInlineTotalBytes: 50 * 1024 * 1024,
    modelCatalog: true,
    slashCommands: true,
    hotSwitchModel: true,
    hotSwitchPermission: true,
    compact: false,
    compactCustomInstructions: false,
    forkSession: false,
    forkAtTurn: false,
    listNativeSessions: false,
    subagents: false,
    subagentCancel: false,
    injectHistory: false,
    contextUsage: false,
    dynamicCapabilities: true,
  },
  opencode: {
    textStreaming: true,
    toolProgress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    imageInline: true,
    pdfInline: false,
    maxInlineAttachmentBytes: 10 * 1024 * 1024,
    maxInlineTotalBytes: 20 * 1024 * 1024,
    modelCatalog: true,
    slashCommands: true,
    hotSwitchModel: true,
    hotSwitchPermission: true,
    compact: true,
    compactCustomInstructions: false,
    forkSession: true,
    forkAtTurn: true,
    listNativeSessions: true,
    subagents: true,
    subagentCancel: false,
    injectHistory: false,
    contextUsage: true,
    dynamicCapabilities: false,
  },
  pi: {
    textStreaming: true,
    toolProgress: true,
    interrupt: true,
    approval: true,
    question: true,
    resume: true,
    imageInline: true,
    pdfInline: false,
    maxInlineAttachmentBytes: 10 * 1024 * 1024,
    maxInlineTotalBytes: 20 * 1024 * 1024,
    modelCatalog: true,
    slashCommands: true,
    hotSwitchModel: true,
    hotSwitchPermission: false,
    compact: true,
    compactCustomInstructions: true,
    forkSession: true,
    forkAtTurn: true,
    listNativeSessions: true,
    subagents: true,
    subagentCancel: false,
    injectHistory: false,
    contextUsage: true,
    dynamicCapabilities: false,
  },
  acp: {
    textStreaming: true,
    toolProgress: false,
    interrupt: true,
    approval: true,
    question: false,
    resume: false,
    imageInline: false,
    pdfInline: false,
    maxInlineAttachmentBytes: null,
    maxInlineTotalBytes: null,
    modelCatalog: false,
    slashCommands: false,
    hotSwitchModel: false,
    hotSwitchPermission: false,
    compact: false,
    compactCustomInstructions: false,
    forkSession: false,
    forkAtTurn: false,
    listNativeSessions: false,
    subagents: false,
    subagentCancel: false,
    injectHistory: false,
    contextUsage: false,
    dynamicCapabilities: true,
  },
};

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

// Returns the authoritative default capability baseline for any provider driver ID (falling back conservatively to ACP).
export function getDefaultDriverCapabilities(
  providerId: string,
): ProviderCapabilities {
  if (providerId in DEFAULT_DRIVER_CAPABILITIES) {
    return DEFAULT_DRIVER_CAPABILITIES[providerId as ProviderDriverKind];
  }
  return DEFAULT_DRIVER_CAPABILITIES.acp;
}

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
