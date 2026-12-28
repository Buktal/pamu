// Claude Code model and native slash-command catalog discovery: maps SDK ModelInfo and
// SlashCommand records to Pamu contracts and supports standalone on-demand probing without
// sending any LLM prompt.
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import {
  type Query,
  query,
  type SDKUserMessage,
  type ModelInfo as SdkModelInfo,
  type SlashCommand as SdkSlashCommand,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  ModelInfo,
  ProviderCatalog,
  SlashCommandInfo,
} from "@pamu/contracts";
import {
  resolveBridgeRestrictedSettingsPath,
  resolveBridgeSettingSources,
} from "@/policy";
import { requireClaudeExecutable } from "@/state";

const STANDALONE_CATALOG_TIMEOUT_MS = 10_000;

// Maps Claude Agent SDK ModelInfo rows into Pamu ModelInfo contracts, skipping the synthetic "default" alias.
export function mapClaudeModels(models: readonly SdkModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  const out: ModelInfo[] = [];
  for (const item of models) {
    const id = item.value?.trim() ?? "";
    if (!id || id.toLowerCase() === "default") continue;
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const effortLevels = item.supportsEffort
      ? (item.supportedEffortLevels ?? [])
          .map((level) => level.trim().toLowerCase())
          .filter((level) => level.length > 0)
      : [];
    const defaultEffort = effortLevels.includes("medium")
      ? "medium"
      : (effortLevels[0] ?? null);

    const rawWindow = (item as { contextWindow?: unknown }).contextWindow;
    const contextWindow =
      typeof rawWindow === "number" &&
      Number.isFinite(rawWindow) &&
      rawWindow > 0
        ? Math.trunc(rawWindow)
        : null;

    out.push({
      id,
      displayName: item.displayName?.trim() || id,
      description: item.description?.trim() || null,
      supportsVision: true,
      effortLevels,
      defaultEffort,
      contextWindow,
    });
  }
  return out;
}

// Maps Claude Agent SDK SlashCommand entries into Pamu native SlashCommandInfo contracts.
export function mapClaudeSlashCommands(
  commands: readonly SdkSlashCommand[],
): SlashCommandInfo[] {
  const seen = new Set<string>();
  const out: SlashCommandInfo[] = [];
  for (const item of commands) {
    const name = (item.name ?? "").trim().replace(/^\/+/, "");
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      name,
      description: item.description?.trim() || null,
      argumentHint: item.argumentHint?.trim() || null,
      source: "native",
    });
  }
  return out;
}

// Queries an already-initialized SDK Query handle for supported models and slash commands.
export async function collectCatalogFromQuery(
  handle: Pick<Query, "supportedModels" | "supportedCommands">,
): Promise<ProviderCatalog> {
  const [modelsRes, commandsRes] = await Promise.allSettled([
    handle.supportedModels(),
    handle.supportedCommands(),
  ]);
  const models =
    modelsRes.status === "fulfilled" && Array.isArray(modelsRes.value)
      ? mapClaudeModels(modelsRes.value)
      : [];
  const slashCommands =
    commandsRes.status === "fulfilled" && Array.isArray(commandsRes.value)
      ? mapClaudeSlashCommands(commandsRes.value)
      : [];
  return { models, slashCommands };
}

// Probes Claude Code models and native slash commands on demand without submitting any user prompt.
export async function probeStandaloneClaudeCatalog(
  claudeExecutable: string,
  cwd: string,
): Promise<ProviderCatalog> {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
  const settingSources = resolveBridgeSettingSources();
  const restrictedSettingsPath = resolveBridgeRestrictedSettingsPath();
  const resolvedExecutable = requireClaudeExecutable(claudeExecutable);
  const handle = query({
    prompt: prompts as AsyncIterable<SDKUserMessage>,
    options: {
      abortController: abort,
      cwd,
      executable: "node",
      pathToClaudeCodeExecutable: resolvedExecutable,
      permissionMode: "default",
      settingSources,
      ...(restrictedSettingsPath ? { settings: restrictedSettingsPath } : {}),
      persistSession: false,
      env: { ...process.env, DISABLE_AUTOUPDATER: "1", MISE_OFFLINE: "1" },
    },
  });

  // Drain iterator errors silently once we abort the idle probe session.
  const drain = (async () => {
    try {
      for await (const _msg of handle) {
        if (abort.signal.aborted) break;
      }
    } catch {
      // Expected when aborting the idle probe query.
    }
  })();

  const timeoutAbort = new AbortController();
  const timeoutPromise = delay(STANDALONE_CATALOG_TIMEOUT_MS, undefined, {
    signal: timeoutAbort.signal,
  }).then(() => {
    throw new Error("Claude 模型目录查询超时");
  });
  // Suppress expected AbortError rejection when the catalog probe settles before the deadline.
  timeoutPromise.catch(() => {});
  try {
    return await Promise.race([
      collectCatalogFromQuery(handle),
      timeoutPromise,
    ]);
  } finally {
    timeoutAbort.abort();
    prompts.end();
    abort.abort();
    const drainAbort = new AbortController();
    try {
      await Promise.race([
        drain,
        delay(1_000, undefined, { signal: drainAbort.signal }).catch(() => {}),
      ]);
    } finally {
      drainAbort.abort();
    }
  }
}
