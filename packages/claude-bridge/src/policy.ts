// Claude Code permission policy resolver: maps Pamu's four PermissionModes to SDK query options,
// enforces fail-closed bypass downgrade when local Claude settings forbid bypass, and derives
// a deterministic policy key so mode changes trigger clean query restart-and-resume.
import { homedir } from "node:os";
import path from "node:path";
import type {
  Options as ClaudeQueryOptions,
  PermissionMode as SdkPermissionMode,
  SettingSource,
} from "@anthropic-ai/claude-agent-sdk";
import type { PermissionMode, TurnInput } from "@pamu/contracts";
import { z } from "zod";
import { readBoundedRegularFile } from "./attachments";

// Read-only built-in Claude tools permitted while the thread is in `read_only` mode.
export const CLAUDE_READ_ONLY_TOOLS = [
  "Read",
  "Glob",
  "Grep",
  "LS",
  "WebFetch",
  "WebSearch",
  "TodoRead",
  "NotebookRead",
  "ToolSearch",
  "AskUserQuestion",
] as const;

// Explicitly disallowed write and execution tools reinforced in `read_only` mode.
export const CLAUDE_READ_ONLY_DISALLOWED_TOOLS = [
  "Bash",
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "KillShell",
  "TodoWrite",
  "TaskCreate",
  "TaskUpdate",
  "Agent",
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
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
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

const MAX_CLAUDE_SETTINGS_BYTES = 1024 * 1024;

// Reads one optional Claude settings JSON file, failing closed (bypassDisabled: true) if corrupt or unreadable.
async function readBypassFile(
  filePath: string,
): Promise<ClaudeBypassAvailability> {
  try {
    const result = await readBoundedRegularFile(
      filePath,
      MAX_CLAUDE_SETTINGS_BYTES,
    );
    if (!result.ok) {
      return { bypassDisabled: true, autoDisabled: false };
    }
    const parsed: unknown = JSON.parse(result.bytes.toString("utf8"));
    return extractBypassRestrictions(parsed);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { bypassDisabled: false, autoDisabled: false };
    }
    // Fail closed when an existing settings file cannot be parsed or read.
    return { bypassDisabled: true, autoDisabled: false };
  }
}

// Parses Pamu's allowed settingSources env var, defaulting fail-closed to ["user"] only.
export function resolveBridgeSettingSources(
  raw: string | undefined = process.env.PAMU_CLAUDE_SETTING_SOURCES,
): SettingSource[] {
  if (!raw || raw.trim().length === 0) {
    return ["user"];
  }
  const allowed = new Set<SettingSource>(["user", "project", "local"]);
  const parsed: SettingSource[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim() as SettingSource;
    if (allowed.has(trimmed) && !parsed.includes(trimmed)) {
      parsed.push(trimmed);
    }
  }
  return parsed.length > 0 ? parsed : ["user"];
}

// Inspects user and workspace Claude settings for fail-closed bypass/auto disable flags.
// Workspace files are read strictly as bounded JSON for downward-only restrictions (never granting
// permissions or loading hooks/MCPs, which remain gated by `resolveBridgeSettingSources()`).
export async function resolveClaudeBypassAvailability(
  cwd: string,
): Promise<ClaudeBypassAvailability> {
  const envDisable =
    process.env.PAMU_CLAUDE_DISABLE_BYPASS?.trim().toLowerCase();
  if (envDisable === "1" || envDisable === "true" || envDisable === "disable") {
    const envDisableAuto =
      process.env.PAMU_CLAUDE_DISABLE_AUTO?.trim().toLowerCase();
    return {
      bypassDisabled: true,
      autoDisabled:
        envDisableAuto === "1" ||
        envDisableAuto === "true" ||
        envDisableAuto === "disable",
    };
  }
  const configRoot =
    process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(homedir(), ".claude");
  const candidates = [
    path.join(configRoot, "settings.json"),
    path.join(configRoot, "remote-settings.json"),
    path.join(cwd, ".claude", "settings.json"),
    path.join(cwd, ".claude", "settings.local.json"),
  ];
  const results = await Promise.all(candidates.map(readBypassFile));
  return {
    bypassDisabled: results.some((item) => item.bypassDisabled),
    autoDisabled: results.some((item) => item.autoDisabled),
  };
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

// Compiles a Pamu TurnInput into a concrete Claude SDK query policy with fail-closed downgrade protection.
export async function resolveClaudeQueryPolicy(
  input: TurnInput,
  cwd: string,
): Promise<ClaudeQueryPolicy> {
  const mode: PermissionMode = input.permissionMode ?? "read_only";
  const modelId = input.modelId?.trim() || undefined;
  const effort = normalizeClaudeEffort(input.reasoningEffort);

  let sdkPermissionMode: SdkPermissionMode;
  let readOnly = false;
  let allowDangerouslySkipPermissions = false;
  let downgradedFromBypass = false;
  let tools: string[] | undefined;
  let allowedTools: string[] | undefined;
  let disallowedTools: string[] | undefined;

  switch (mode) {
    case "read_only":
      sdkPermissionMode = "default";
      readOnly = true;
      tools = [...CLAUDE_READ_ONLY_TOOLS];
      allowedTools = [...CLAUDE_READ_ONLY_TOOLS];
      disallowedTools = [...CLAUDE_READ_ONLY_DISALLOWED_TOOLS];
      break;
    case "ask":
      sdkPermissionMode = "default";
      break;
    case "auto_edit":
      sdkPermissionMode = "acceptEdits";
      break;
    case "full_access": {
      const availability = await resolveClaudeBypassAvailability(cwd);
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

  const baseKey = JSON.stringify({
    mode,
    sdkPermissionMode,
    readOnly,
    allowDangerouslySkipPermissions,
    effort: effort ?? null,
  });

  const key = JSON.stringify({
    baseKey,
    modelId: modelId ?? null,
  });

  return {
    key,
    baseKey,
    mode,
    sdkPermissionMode,
    readOnly,
    allowDangerouslySkipPermissions,
    downgradedFromBypass,
    tools,
    allowedTools,
    disallowedTools,
    modelId,
    effort,
  };
}

// Reads the optional temporary restricted settings file path injected by the Rust adapter.
export function resolveBridgeRestrictedSettingsPath(
  raw: string | undefined = process.env.PAMU_CLAUDE_RESTRICTED_SETTINGS_FILE,
): string | undefined {
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}
