// Claude Code permission policy resolver: maps Pamu's four PermissionModes to SDK query options,
// consults the official SDK `resolveSettings()` engine for bypass/auto restrictions (with a short
// TTL cache so Windows registry checks do not repeat per turn), and derives deterministic policy keys.
import path from "node:path";
import {
  type Options as ClaudeQueryOptions,
  resolveSettings,
  type PermissionMode as SdkPermissionMode,
} from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, TurnInput } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { z } from "zod";

// Read-only built-in Claude tools permitted while the thread is in `read_only` mode.
export const CLAUDE_READ_ONLY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "LSP",
  "WebFetch",
  "WebSearch",
  "TodoRead",
  "TaskGet",
  "TaskList",
  "NotebookRead",
  "ToolSearch",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "AskUserQuestion",
] as const;

const READ_ONLY_TOOL_SET = new Set<string>(CLAUDE_READ_ONLY_TOOLS);

// Checks whether a Claude tool name is on the read-only allowlist.
export function isClaudeReadOnlyTool(toolName: string): boolean {
  return READ_ONLY_TOOL_SET.has(toolName);
}

// Local Claude CLI settings flags that restrict bypass or auto permission modes.
export interface ClaudeBypassAvailability {
  bypassDisabled: boolean;
  autoDisabled: boolean;
}

// Resolved SDK query policy and cache key for one Claude turn.
export interface ClaudeQueryPolicy {
  key: string;
  baseKey: string;
  mode: PermissionMode;
  sdkPermissionMode: SdkPermissionMode;
  readOnly: boolean;
  allowDangerouslySkipPermissions: boolean;
  downgradedFromBypass: boolean;
  modelId?: string;
  effort?: ClaudeQueryOptions["effort"];
}

const disableFlagSchema = z.union([z.literal("disable"), z.literal(true)]);
const claudeSettingsPermissionsSchema = z.object({
  disableBypassPermissionsMode: z.unknown().optional(),
  disableAutoMode: z.unknown().optional(),
});
const claudeSettingsBypassSchema = z.object({
  disableBypassPermissionsMode: z.unknown().optional(),
  disableAutoMode: z.unknown().optional(),
  permissions: z.unknown().optional(),
});

// Returns whether a raw Claude settings flag disables a mode (`"disable"` or `true`).
function isDisableFlagEnabled(value: unknown): boolean {
  return disableFlagSchema.safeParse(value).success;
}

// Checks whether a raw Claude settings JSON object disables bypass or auto modes.
function extractBypassRestrictions(raw: unknown): ClaudeBypassAvailability {
  const parsed = claudeSettingsBypassSchema.safeParse(raw);
  if (!parsed.success) {
    return { bypassDisabled: false, autoDisabled: false };
  }
  const { data } = parsed;
  const parsedPermissions = claudeSettingsPermissionsSchema.safeParse(
    data.permissions,
  );
  const permissions = parsedPermissions.success
    ? parsedPermissions.data
    : undefined;
  const bypassDisabled =
    isDisableFlagEnabled(permissions?.disableBypassPermissionsMode) ||
    isDisableFlagEnabled(data.disableBypassPermissionsMode);
  const autoDisabled =
    isDisableFlagEnabled(data.disableAutoMode) ||
    isDisableFlagEnabled(permissions?.disableAutoMode);
  return { bypassDisabled, autoDisabled };
}

export const BYPASS_CACHE_TTL_MS = 15_000;
export const MAX_BYPASS_CACHE_ENTRIES = 32;
const bypassCache = new LRUCache<string, ClaudeBypassAvailability>({
  max: MAX_BYPASS_CACHE_ENTRIES,
  ttl: BYPASS_CACHE_TTL_MS,
});

// Inspects effective Claude settings via the official SDK `resolveSettings()` helper, skipping
// corrupt/empty files naturally instead of fail-closing `full_access`.
export async function resolveClaudeBypassAvailability(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClaudeBypassAvailability> {
  const envDisable = env.PAMU_CLAUDE_DISABLE_BYPASS?.trim().toLowerCase();
  if (envDisable === "1" || envDisable === "true" || envDisable === "disable") {
    const envDisableAuto = env.PAMU_CLAUDE_DISABLE_AUTO?.trim().toLowerCase();
    return {
      bypassDisabled: true,
      autoDisabled:
        envDisableAuto === "1" ||
        envDisableAuto === "true" ||
        envDisableAuto === "disable",
    };
  }
  const resolvedCwd = path.resolve(cwd);
  const envConfigDir = env.CLAUDE_CONFIG_DIR?.trim() ?? "";
  const processConfigDir = process.env.CLAUDE_CONFIG_DIR?.trim() ?? "";
  // SDK `resolveSettings()` reads `process.env.CLAUDE_CONFIG_DIR`, so skip caching on divergent overrides.
  const canUseCache = envConfigDir === processConfigDir;
  const cacheKey = `${resolvedCwd}::${envConfigDir}`;
  if (canUseCache) {
    const cached = bypassCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }
  }

  let value: ClaudeBypassAvailability = {
    bypassDisabled: false,
    autoDisabled: false,
  };
  try {
    const resolved = await resolveSettings({
      cwd: resolvedCwd,
      settingSources: ["user", "project", "local"],
    });
    const effective = extractBypassRestrictions(resolved.effective);
    const sourceFlags = resolved.sources.map((src) =>
      extractBypassRestrictions(src.settings),
    );
    value = {
      bypassDisabled:
        effective.bypassDisabled ||
        sourceFlags.some((item) => item.bypassDisabled),
      autoDisabled:
        effective.autoDisabled || sourceFlags.some((item) => item.autoDisabled),
    };
  } catch {
    // Do not cache transient inspection failures as fail-open; let CLI `system/init` stay authoritative.
    return { bypassDisabled: false, autoDisabled: false };
  }

  if (canUseCache) {
    bypassCache.set(cacheKey, value);
  }
  return value;
}

// Validates an optional reasoning effort string against the Claude SDK's supported effort levels.
function normalizeClaudeEffort(
  raw: string | null | undefined,
): ClaudeQueryOptions["effort"] | undefined {
  switch (raw?.trim().toLowerCase()) {
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return undefined;
  }
}

// Maps an effective Claude SDK permission mode back to Pamu's canonical PermissionMode.
export function sdkPermissionModeToPamuMode(
  sdkMode: SdkPermissionMode,
): PermissionMode {
  switch (sdkMode) {
    case "bypassPermissions":
      return "full_access";
    case "acceptEdits":
      return "auto_edit";
    case "plan":
      return "read_only";
    default:
      return "ask";
  }
}

// Builds deterministic policy cache keys for idle-query reuse and permission hot-switch checks.
export function buildClaudePolicyKeys(params: {
  mode: PermissionMode;
  sdkPermissionMode: SdkPermissionMode;
  readOnly: boolean;
  allowDangerouslySkipPermissions: boolean;
  effort: ClaudeQueryOptions["effort"] | undefined;
  modelId: string | undefined;
}): { baseKey: string; key: string } {
  const baseKey = JSON.stringify({
    mode: params.mode,
    sdkPermissionMode: params.sdkPermissionMode,
    readOnly: params.readOnly,
    allowDangerouslySkipPermissions: params.allowDangerouslySkipPermissions,
    effort: params.effort ?? null,
  });
  const key = JSON.stringify({
    baseKey,
    modelId: params.modelId ?? null,
  });
  return { baseKey, key };
}

// Compiles a Pamu TurnInput into a concrete Claude SDK query policy with bypass downgrade checks.
export async function resolveClaudeQueryPolicy(
  input: TurnInput,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ClaudeQueryPolicy> {
  const mode: PermissionMode = input.permissionMode ?? "ask";
  const modelId = input.modelId?.trim() || undefined;
  const effort = normalizeClaudeEffort(input.reasoningEffort);

  let sdkPermissionMode: SdkPermissionMode;
  let readOnly = false;
  let allowDangerouslySkipPermissions = false;
  let downgradedFromBypass = false;

  switch (mode) {
    case "read_only":
      sdkPermissionMode = "plan";
      readOnly = true;
      break;
    case "ask":
      sdkPermissionMode = "default";
      break;
    case "auto_edit":
      sdkPermissionMode = "acceptEdits";
      break;
    case "full_access": {
      const availability = await resolveClaudeBypassAvailability(cwd, env);
      if (availability.bypassDisabled) {
        downgradedFromBypass = true;
        sdkPermissionMode = availability.autoDisabled
          ? "default"
          : "acceptEdits";
      } else {
        sdkPermissionMode = "bypassPermissions";
        allowDangerouslySkipPermissions = true;
      }
      break;
    }
  }

  const effectiveMode: PermissionMode = downgradedFromBypass
    ? sdkPermissionModeToPamuMode(sdkPermissionMode)
    : mode;
  const { baseKey, key } = buildClaudePolicyKeys({
    mode: effectiveMode,
    sdkPermissionMode,
    readOnly,
    allowDangerouslySkipPermissions,
    effort,
    modelId,
  });

  return {
    key,
    baseKey,
    mode: effectiveMode,
    sdkPermissionMode,
    readOnly,
    allowDangerouslySkipPermissions,
    downgradedFromBypass,
    modelId,
    effort,
  };
}

// Reads the optional temporary restricted settings file path injected by the Rust adapter.
export function resolveBridgeRestrictedSettingsPath(
  raw?: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const trimmed = (raw ?? env.PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE)?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}
