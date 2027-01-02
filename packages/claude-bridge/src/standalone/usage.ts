/**
 * Standalone zero-token Claude Code quota probe invoking the official SDK/CLI `get_usage`
 * control request via runtime capability detection, degrading cleanly to empty windows whenever
 * the experimental SDK method is absent, changed, rejected, or timed out.
 */
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { QuotaWindowSlot } from "@pamu/contracts";
import { resolveBridgeRestrictedSettingsPath } from "@/policy";
import { requireClaudeExecutable } from "@/state";
import { formatClaudeQuotaLabel, normalizeEpochMs } from "@/turn/turns";
import { asRecord } from "@/util";

/** Hard timeout (ms) for standalone zero-token `get_usage` probes before falling back to cache. */
export const STANDALONE_USAGE_TIMEOUT_MS = 10_000;

const PLAN_QUOTA_WINDOW_KEYS = [
  "five_hour",
  "seven_day",
  "seven_day_sonnet",
  "seven_day_opus",
] as const;

const USAGE_METHOD_CANDIDATES = [
  "usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET",
  "usage",
  "getUsage",
] as const;

type UsageControlMethod = (opts?: {
  skipBehaviors?: boolean;
}) => Promise<unknown>;

// Parses one `get_usage` rate-limit entry whose utilization field is already scaled 0–100.
function parseUsageWindowEntry(
  windowId: string,
  raw: unknown,
): QuotaWindowSlot | null {
  const entry = asRecord(raw);
  if (!entry) return null;

  const rawPercent =
    typeof entry.utilization === "number" && Number.isFinite(entry.utilization)
      ? entry.utilization
      : typeof entry.utilization_precise === "number" &&
          Number.isFinite(entry.utilization_precise)
        ? entry.utilization_precise
        : typeof entry.usedPercent === "number" &&
            Number.isFinite(entry.usedPercent)
          ? entry.usedPercent
          : null;
  const usedPercent =
    rawPercent !== null ? Math.min(100, Math.max(0, rawPercent)) : null;

  const resetAtMs =
    normalizeEpochMs(entry.resets_at) ??
    normalizeEpochMs(entry.resetsAt) ??
    normalizeEpochMs(entry.resetAt) ??
    null;

  if (usedPercent === null && resetAtMs === null) return null;
  return {
    windowId,
    label: formatClaudeQuotaLabel(windowId),
    usedPercent,
    resetAtMs,
  };
}

// Extracts subscription quota windows from an official `get_usage` control response payload.
export function parseClaudeUsageControlResponse(
  response: unknown,
): QuotaWindowSlot[] {
  const rec = asRecord(response);
  if (!rec) return [];
  if (
    rec.rate_limits_available === false ||
    rec.rateLimitsAvailable === false
  ) {
    return [];
  }
  const rateLimits = asRecord(rec.rate_limits) ?? asRecord(rec.rateLimits);
  if (!rateLimits) return [];

  const windows: QuotaWindowSlot[] = [];
  for (const key of PLAN_QUOTA_WINDOW_KEYS) {
    const slot = parseUsageWindowEntry(key, rateLimits[key]);
    if (slot) windows.push(slot);
  }
  return windows;
}

// Detects the experimental or stabilized SDK usage control method at runtime without throwing.
function resolveUsageControlMethod(handle: unknown): UsageControlMethod | null {
  if (!handle || typeof handle !== "object") return null;
  for (const name of USAGE_METHOD_CANDIDATES) {
    const candidate: unknown = Reflect.get(handle, name);
    if (typeof candidate === "function") {
      return candidate as UsageControlMethod;
    }
  }
  return null;
}

// Queries plan rate-limit windows from a Query handle, gracefully returning [] when unsupported or failing.
export async function collectUsageFromQuery(
  handle: unknown,
): Promise<QuotaWindowSlot[]> {
  const usageMethod = resolveUsageControlMethod(handle);
  if (!usageMethod) return [];
  try {
    const response = await usageMethod.call(handle, { skipBehaviors: true });
    return parseClaudeUsageControlResponse(response);
  } catch {
    return [];
  }
}

// Probes Claude Code quota windows on demand without submitting any user prompt or burning tokens.
export async function probeStandaloneClaudeUsage(
  claudeExecutable: string,
  cwd: string,
): Promise<QuotaWindowSlot[]> {
  const prompts = new PassThrough({ objectMode: true });
  const abort = new AbortController();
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
      settingSources: ["user"],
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
  const timeoutPromise = delay(STANDALONE_USAGE_TIMEOUT_MS, undefined, {
    signal: timeoutAbort.signal,
  }).then(() => [] as QuotaWindowSlot[]);
  // Suppress expected AbortError rejection when the usage probe settles before the deadline.
  timeoutPromise.catch(() => {});
  try {
    return await Promise.race([collectUsageFromQuery(handle), timeoutPromise]);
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
