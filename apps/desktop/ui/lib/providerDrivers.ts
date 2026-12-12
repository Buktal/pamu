/**
 * Pure provider driver capability baselines, accent dot class lookup, and secret-free
 * ProviderSettings projection shared across threads, workspace, and providers without
 * importing business features or i18n.
 */
import type {
  ProviderAccentColor,
  ProviderCapabilities,
  ProviderDriverKind,
  ProviderInstanceConfig,
  ProviderSettings,
} from "@pamu/contracts";
import { getInstanceExecutablePath } from "@/agent/shell";

/** Static Tailwind background utility classes for each ProviderAccentColor preset. */
export const PROVIDER_ACCENT_DOT_CLASS: Readonly<
  Record<ProviderAccentColor, string>
> = {
  blue: "bg-provider-accent-blue",
  emerald: "bg-provider-accent-emerald",
  amber: "bg-provider-accent-amber",
  rose: "bg-provider-accent-rose",
  violet: "bg-provider-accent-violet",
  cyan: "bg-provider-accent-cyan",
  orange: "bg-provider-accent-orange",
  slate: "bg-provider-accent-slate",
};

/** Default semantic accent color per driver kind. */
export const DEFAULT_DRIVER_ACCENT_COLOR: Readonly<
  Record<ProviderDriverKind, ProviderAccentColor>
> = {
  claude: "orange",
  codex: "emerald",
  antigravity: "blue",
  opencode: "violet",
  pi: "cyan",
  acp: "slate",
};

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
    contextUsage: false,
    dynamicCapabilities: true,
  },
};

/** Narrow provider instance summary shape passed from shell to threads/session-import without importing provider internals. */
export interface ProviderInstanceSummary {
  instance: ProviderInstanceConfig;
  capabilities: ProviderCapabilities;
}

// Returns the authoritative default capability baseline for any provider driver ID (falling back conservatively to ACP).
export function getDefaultDriverCapabilities(
  providerId: string,
): ProviderCapabilities {
  if (providerId in DEFAULT_DRIVER_CAPABILITIES) {
    return DEFAULT_DRIVER_CAPABILITIES[providerId as ProviderDriverKind];
  }
  return DEFAULT_DRIVER_CAPABILITIES.acp;
}

// Returns the semantic Tailwind background utility class for an instance accent color.
export function resolveAccentDotClass(
  accentColor: ProviderAccentColor | null | undefined,
  driver?: ProviderDriverKind,
): string {
  const effective =
    accentColor ?? (driver ? DEFAULT_DRIVER_ACCENT_COLOR[driver] : "slate");
  return (
    PROVIDER_ACCENT_DOT_CLASS[effective] ?? PROVIDER_ACCENT_DOT_CLASS.slate
  );
}

// Projects one configured ProviderInstanceConfig into secret-free ProviderSettings for runtime IPC.
export function buildInstanceProviderSettings(
  instance: ProviderInstanceConfig,
): ProviderSettings {
  return {
    provider: instance.driver,
    instanceId: instance.id,
    executablePath: getInstanceExecutablePath(instance),
    serverUrl:
      instance.config.driver === "opencode" ? instance.config.serverUrl : null,
    driverConfig: instance.config,
  };
}
