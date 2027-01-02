// Claude Code native session forking via the official Agent SDK `forkSession` and `getSessionMessages`
// APIs. Resolves optional 1-based turn ordinals into exact message UUID cutoffs and deploys forked
// transcripts into the target worktree's encoded project directory without mutating workspace files.
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  type ForkSessionOptions,
  type ForkSessionResult,
  forkSession,
  type GetSessionMessagesOptions,
  getSessionMessages,
  type SessionMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { isToolResultOnlyUserMessage, messagePayloadSchema } from "./sessions";

const MAX_PROJECT_DIR_SLUG_LEN = 200;
const ECRYPTFS_MAX_NAME_LEN = 143;
const PROJECT_DIR_OVERRIDE_RE = /^[A-Za-z0-9_-]{1,64}$/;
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const jsonRecordSchema = z.record(z.string(), z.unknown());

export type ClaudeForkInput = {
  sourceNativeSessionId: string;
  workspace: string;
  targetWorkspace?: string | null;
  upToTurnOrdinal?: number | null;
  upToNativeRef?: string | null;
  title?: string | null;
};

export type ClaudeForkOutput = {
  nativeSessionId: string;
  title: string | null;
};

export type ClaudeForkDeps = {
  forkSession: (
    sessionId: string,
    options?: ForkSessionOptions,
  ) => Promise<ForkSessionResult>;
  getSessionMessages: (
    sessionId: string,
    options?: GetSessionMessagesOptions,
  ) => Promise<SessionMessage[]>;
  env?: NodeJS.ProcessEnv;
};

export class ClaudeForkError extends Error {
  readonly kind: "not_found" | "unsupported" | "protocol";

  constructor(kind: "not_found" | "unsupported" | "protocol", message: string) {
    super(message);
    this.kind = kind;
  }
}

const DEFAULT_DEPS: ClaudeForkDeps = {
  forkSession,
  getSessionMessages,
};

// Computes the signed 32-bit Java-style string hash used by Claude Code for long project paths.
function computeClaudePathHash32(raw: string): number {
  let hash = 0;
  for (let i = 0; i < raw.length; i += 1) {
    hash = ((hash << 5) - hash + raw.charCodeAt(i)) | 0;
  }
  return hash;
}

// Resolves a workspace path to its canonical host representation matching Claude Agent SDK rules.
function canonicalizeWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath);
  let canonical = resolved;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return process.platform === "darwin" ? canonical.normalize("NFC") : canonical;
}

// Resolves the effective Claude config directory (`CLAUDE_CONFIG_DIR` or `~/.claude`).
function resolveClaudeConfigDir(env: NodeJS.ProcessEnv): string {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  const base = configured || join(homedir(), ".claude");
  return base.normalize("NFC");
}

// Returns whether the Linux filesystem hosting `configDir` rejects >143-byte filenames (eCryptfs).
function hasShortNameLimit(configDir: string): boolean {
  if (process.platform !== "linux") return false;
  const projectsDir = join(configDir, "projects");
  const probeBase = existsSync(projectsDir) ? projectsDir : configDir;
  if (!existsSync(probeBase)) return false;
  try {
    lstatSync(join(probeBase, "x".repeat(ECRYPTFS_MAX_NAME_LEN + 1)));
    return false;
  } catch (error) {
    return (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENAMETOOLONG"
    );
  }
}

// Encodes a canonical workspace path into Claude Code's project directory name under `<configDir>/projects/`.
export function encodeClaudeProjectDirName(
  canonicalPath: string,
  configDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.CLAUDE_CODE_PROJECT_DIR_NAME?.trim();
  if (
    env.CLAUDE_CONFIG_DIR?.trim() &&
    override &&
    PROJECT_DIR_OVERRIDE_RE.test(override) &&
    !WINDOWS_RESERVED_NAME_RE.test(override)
  ) {
    return override;
  }
  const sanitized = canonicalPath.replace(/[^a-zA-Z0-9]/g, "-");
  const slug =
    sanitized.length <= MAX_PROJECT_DIR_SLUG_LEN
      ? sanitized
      : `${sanitized.slice(0, MAX_PROJECT_DIR_SLUG_LEN)}-${Math.abs(computeClaudePathHash32(canonicalPath)).toString(36)}`;
  if (
    slug.length > ECRYPTFS_MAX_NAME_LEN &&
    configDir &&
    hasShortNameLimit(configDir)
  ) {
    const suffix = `-${createHash("sha256").update(canonicalPath).digest("hex").slice(0, 16)}`;
    return slug.slice(0, ECRYPTFS_MAX_NAME_LEN - suffix.length) + suffix;
  }
  return slug;
}

// Compares two canonical paths for identity respecting Windows/macOS case-insensitivity.
function isSameWorkspacePath(left: string, right: string): boolean {
  if (process.platform === "win32" || process.platform === "darwin") {
    return left.toLowerCase() === right.toLowerCase();
  }
  return left === right;
}

// Locates the freshly forked `<forkedSessionId>.jsonl` transcript under `<projectsDir>/*/`.
function findForkedTranscriptFile(
  projectsDir: string,
  sourceSlug: string,
  forkedSessionId: string,
): string | null {
  const fileName = `${forkedSessionId}.jsonl`;
  const direct = join(projectsDir, sourceSlug, fileName);
  if (existsSync(direct)) return direct;
  if (!existsSync(projectsDir)) return null;
  for (const entry of readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = join(projectsDir, entry.name, fileName);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

// Rewrites top-level `cwd` fields in a Claude JSONL transcript so the relocated fork binds to `targetCwd`.
function rewriteTranscriptCwd(rawContent: string, targetCwd: string): string {
  const hasTrailingNewline = rawContent.endsWith("\n");
  const lines = rawContent.split(/\r?\n/);
  if (hasTrailingNewline && lines.at(-1) === "") {
    lines.pop();
  }
  const rewritten = lines.map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    try {
      const parsed = jsonRecordSchema.safeParse(JSON.parse(trimmed));
      if (!parsed.success || typeof parsed.data.cwd !== "string") {
        return line;
      }
      return JSON.stringify({ ...parsed.data, cwd: targetCwd });
    } catch {
      return line;
    }
  });
  return hasTrailingNewline
    ? `${rewritten.join("\n")}\n`
    : rewritten.join("\n");
}

// Atomically relocates a forked Claude JSONL transcript into `targetWorkspace`'s project directory.
function relocateForkedSessionToTargetWorkspace(
  forkedSessionId: string,
  sourceWorkspace: string,
  targetWorkspace: string,
  env: NodeJS.ProcessEnv,
): void {
  const canonicalSource = canonicalizeWorkspacePath(sourceWorkspace);
  const canonicalTarget = canonicalizeWorkspacePath(targetWorkspace);
  if (isSameWorkspacePath(canonicalSource, canonicalTarget)) {
    return;
  }
  const configDir = resolveClaudeConfigDir(env);
  const projectsDir = join(configDir, "projects");
  const sourceSlug = encodeClaudeProjectDirName(
    canonicalSource,
    configDir,
    env,
  );
  const targetSlug = encodeClaudeProjectDirName(
    canonicalTarget,
    configDir,
    env,
  );
  const sourceFile = findForkedTranscriptFile(
    projectsDir,
    sourceSlug,
    forkedSessionId,
  );
  if (!sourceFile) {
    throw new ClaudeForkError(
      "protocol",
      `未能定位分叉后的 Claude 原生会话文件 ${forkedSessionId}.jsonl，无法部署到目标工作区目录。`,
    );
  }
  const targetDir = join(projectsDir, targetSlug);
  const targetFile = join(targetDir, `${forkedSessionId}.jsonl`);
  const rewritten = rewriteTranscriptCwd(
    readFileSync(sourceFile, "utf8"),
    canonicalTarget,
  );
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const tempFile = join(
    targetDir,
    `.${forkedSessionId}.${randomUUID()}.jsonl.tmp`,
  );
  try {
    writeFileSync(tempFile, rewritten, { encoding: "utf8", mode: 0o600 });
    renameSync(tempFile, targetFile);
  } catch (error) {
    rmSync(tempFile, { force: true });
    const detail = error instanceof Error ? error.message : String(error);
    throw new ClaudeForkError(
      "protocol",
      `无法将分叉后的 Claude 原生会话写入目标工作区目录：${detail}`,
    );
  }
  if (!isSameWorkspacePath(sourceFile, targetFile)) {
    rmSync(sourceFile, { force: true });
  }
}

// Resolves a 1-based logical turn ordinal into the inclusive message UUID at the end of that turn.
export function resolveClaudeTurnCutoffMessageId(
  messages: readonly SessionMessage[],
  upToTurnOrdinal: number,
): string | null {
  if (!Number.isInteger(upToTurnOrdinal) || upToTurnOrdinal < 1) {
    return null;
  }

  let currentTurn = 0;
  let cutoffUuid: string | null = null;

  for (const entry of messages) {
    // Only consider top-level main-session user/assistant records (ignore subagent/system records).
    if (
      entry.parent_tool_use_id !== null &&
      entry.parent_tool_use_id !== undefined
    ) {
      continue;
    }
    const parsedMessage = messagePayloadSchema.safeParse(entry.message);
    const messageRecord = parsedMessage.success ? parsedMessage.data : null;
    if (entry.type === "user") {
      if (isToolResultOnlyUserMessage(messageRecord?.content)) {
        if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
          cutoffUuid = entry.uuid;
        }
        continue;
      }
      currentTurn += 1;
      if (currentTurn > upToTurnOrdinal) {
        break;
      }
      if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
        cutoffUuid = entry.uuid;
      }
    } else if (entry.type === "assistant") {
      if (currentTurn === upToTurnOrdinal && entry.uuid.trim().length > 0) {
        cutoffUuid = entry.uuid;
      }
    }
  }

  return cutoffUuid;
}

// Executes one standalone Claude native session fork via the Agent SDK, resolving turn-level cutoffs when requested.
export async function runClaudeForkSession(
  input: ClaudeForkInput,
  deps: ClaudeForkDeps = DEFAULT_DEPS,
): Promise<ClaudeForkOutput> {
  const sourceNativeSessionId = input.sourceNativeSessionId?.trim() ?? "";
  if (!sourceNativeSessionId) {
    throw new ClaudeForkError(
      "not_found",
      "源线程缺少有效的 Claude 原生会话标识。",
    );
  }
  const workspace = input.workspace?.trim() ?? "";
  if (!workspace) {
    throw new ClaudeForkError(
      "protocol",
      "缺少源工作区路径，无法执行 Claude 会话分叉。",
    );
  }

  let upToMessageId = input.upToNativeRef?.trim() || undefined;
  if (!upToMessageId && input.upToTurnOrdinal != null) {
    const messages = await deps.getSessionMessages(sourceNativeSessionId, {
      dir: workspace,
    });
    if (!Array.isArray(messages) || messages.length === 0) {
      throw new ClaudeForkError(
        "not_found",
        `未能从 Claude 原生会话 ${sourceNativeSessionId} 读取历史消息，无法定位第 ${input.upToTurnOrdinal} 轮。`,
      );
    }
    const resolved = resolveClaudeTurnCutoffMessageId(
      messages,
      input.upToTurnOrdinal,
    );
    if (!resolved) {
      throw new ClaudeForkError(
        "not_found",
        `未在 Claude 原生会话 ${sourceNativeSessionId} 中找到第 ${input.upToTurnOrdinal} 轮对应的消息边界。`,
      );
    }
    upToMessageId = resolved;
  }

  const options: ForkSessionOptions = { dir: workspace };
  if (upToMessageId) {
    options.upToMessageId = upToMessageId;
  }
  const trimmedTitle = input.title?.trim();
  if (trimmedTitle) {
    options.title = trimmedTitle;
  }

  let result: ForkSessionResult;
  try {
    result = await deps.forkSession(sourceNativeSessionId, options);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const lowered = detail.toLowerCase();
    if (
      lowered.includes("not found") ||
      lowered.includes("invalid sessionid")
    ) {
      throw new ClaudeForkError("not_found", detail);
    }
    throw new ClaudeForkError("protocol", detail);
  }

  const forkedId = result?.sessionId?.trim() ?? "";
  if (!forkedId || forkedId === sourceNativeSessionId) {
    throw new ClaudeForkError(
      "protocol",
      "Claude SDK 未返回独立的新原生会话 ID。",
    );
  }

  const targetWorkspace = input.targetWorkspace?.trim();
  if (targetWorkspace) {
    relocateForkedSessionToTargetWorkspace(
      forkedId,
      workspace,
      targetWorkspace,
      deps.env ?? process.env,
    );
  }

  return {
    nativeSessionId: forkedId,
    title: trimmedTitle ?? null,
  };
}
