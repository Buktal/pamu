// Embedded Pi extension enforcing Pamu's four PermissionMode tiers (`read_only`, `ask`,
// `auto_edit`, `full_access`) with symlink-safe workspace boundary checks and dynamic MCP tool
// discovery/registration against Pamu Internal Listener A and authorized external MCP servers.
// Mirrors `APPROVAL_COMMAND_JSON_KEYS` from `core/provider-api/src/tools.rs` and command-list keys
// from `core/runtime/src/runtime/command_rules/mod.rs` so approval previews never truncate commands.
import * as fs from "node:fs";
import * as path from "node:path";
import {
  buildRegisteredMcpToolName,
  discoverAndRegisterMcpTools,
} from "./mcp_client.js";

export { buildRegisteredMcpToolName };

const PERMISSION_MODE_ENV = "PAMU_PI_PERMISSION_MODE";
const WORKSPACE_ROOT_ENV = "PAMU_PI_WORKSPACE";
const MAX_SYMLINK_HOPS = 40;
const MAX_INPUT_PREVIEW_CHARS = 4000;
const MAX_PREVIEW_FIELD_CHARS = 512;

const COMMAND_PAYLOAD_KEYS = new Set([
  "command",
  "CommandLine",
  "command_line",
  "commandLine",
  "cmd",
  "commands",
  "resources",
]);

const READ_ONLY_TOOLS = new Set(["read", "ls", "find", "grep"]);
const FILE_EDIT_TOOLS = new Set([
  "edit",
  "write",
  "multi_edit",
  "apply_patch",
  "write_file",
  "edit_file",
  "create_file",
  "delete",
  "delete_file",
  "move",
  "move_file",
  "patch",
]);

const SINGLE_PATH_KEYS = [
  "path",
  "file_path",
  "filePath",
  "target_path",
  "targetPath",
  "old_path",
  "oldPath",
  "new_path",
  "newPath",
  "source",
  "destination",
];
const MULTI_PATH_KEYS = ["paths", "files", "file_paths", "filePaths"];

// Reads the immutable permission mode injected by Pamu, failing closed to `ask` if unset.
function resolvePermissionMode() {
  const raw = (process.env[PERMISSION_MODE_ENV] || "").trim().toLowerCase();
  if (
    raw === "read_only" ||
    raw === "ask" ||
    raw === "auto_edit" ||
    raw === "full_access"
  ) {
    return raw;
  }
  return "ask";
}

// Truncates one non-command field value for approval preview display while preserving valid JSON.
function truncatePreviewValue(value, budget) {
  if (typeof value === "string") {
    if (value.length <= budget) return value;
    return `${value.slice(0, budget)}... (${value.length - budget} chars omitted)`;
  }
  let raw;
  try {
    raw = JSON.stringify(value);
  } catch {
    raw = String(value);
  }
  if (raw === undefined || raw.length <= budget) return value;
  return `${raw.slice(0, budget)}... (${raw.length - budget} chars omitted)`;
}

// Formats tool call arguments as valid JSON when `input` is an object, preserving all command
// payload keys untruncated so Pamu's command rule engine can inspect full commands.
export function formatToolInput(input) {
  let text;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= MAX_INPUT_PREVIEW_CHARS) return text;
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const compact = {};
    for (const [key, value] of Object.entries(input)) {
      if (COMMAND_PAYLOAD_KEYS.has(key)) {
        compact[key] = value;
      }
    }
    let remaining = MAX_INPUT_PREVIEW_CHARS;
    for (const [key, value] of Object.entries(input)) {
      if (COMMAND_PAYLOAD_KEYS.has(key)) continue;
      if (remaining <= 0) {
        compact._truncated = true;
        break;
      }
      const next = truncatePreviewValue(
        value,
        Math.min(MAX_PREVIEW_FIELD_CHARS, remaining),
      );
      if (next !== value) {
        compact._truncated = true;
      }
      compact[key] = next;
      try {
        remaining -= (JSON.stringify(next) ?? "").length + key.length + 6;
      } catch {
        remaining = 0;
      }
    }
    try {
      return JSON.stringify(compact, null, 2);
    } catch {
      // Fall through to bounded string preview below.
    }
  }
  return `${text.slice(0, MAX_INPUT_PREVIEW_CHARS)}\n... (${text.length - MAX_INPUT_PREVIEW_CHARS} more characters omitted)`;
}

// Collects candidate file paths declared in a file-mutation tool's input object.
function collectInputPaths(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return [];
  }
  const paths = [];
  const pushCandidate = (raw) => {
    if (typeof raw !== "string") return;
    const normalized = raw.trim().replace(/^@/, "").trim();
    if (normalized.length > 0) {
      paths.push(normalized);
    }
  };
  for (const key of SINGLE_PATH_KEYS) {
    pushCandidate(input[key]);
  }
  for (const key of MULTI_PATH_KEYS) {
    const list = input[key];
    if (Array.isArray(list)) {
      for (const item of list) {
        pushCandidate(item);
      }
    }
  }
  return paths;
}

// Normalizes a canonical path for containment checks across POSIX and Windows.
function normalizeForCompare(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// Checks whether `candidate` lies equal to or strictly beneath `canonicalRoot`.
function isWithinCanonicalRoot(canonicalRoot, candidate) {
  const rootCmp = normalizeForCompare(canonicalRoot);
  const candCmp = normalizeForCompare(candidate);
  const rel = path.relative(rootCmp, candCmp);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// Strips Windows extended-length prefixes returned by `fs.readlinkSync`.
function stripWindowsExtendedPrefix(raw) {
  if (raw.startsWith("\\\\?\\UNC\\")) {
    return `\\\\${raw.slice(8)}`;
  }
  if (raw.startsWith("\\\\?\\")) {
    return raw.slice(4);
  }
  return raw;
}

// Returns whether `raw` is a Windows drive-relative path without a root separator.
function isWindowsDriveRelative(raw) {
  return process.platform === "win32" && /^[A-Za-z]:(?![\\/])/.test(raw);
}

// Splits a raw path into `{ root, segments }` without performing lexical `..` folding.
function splitRawPath(rawPath) {
  const parsed = path.parse(rawPath);
  const rest = rawPath.slice(parsed.root.length);
  const segments = rest.split(/[\\/]+/).filter((part) => part.length > 0);
  return { root: parsed.root, segments };
}

// Appends a single non-navigational segment onto `base` without calling `path.join`.
function appendRawSegment(base, segment) {
  if (base.endsWith("/") || base.endsWith("\\")) {
    return `${base}${segment}`;
  }
  return `${base}${path.sep}${segment}`;
}

// Expands one symbolic link target at `linkPath` into `queue` without lexical folding.
function expandSymlinkIntoQueue(linkPath, current, queue) {
  let linkTarget;
  try {
    linkTarget = stripWindowsExtendedPrefix(fs.readlinkSync(linkPath));
  } catch {
    return null;
  }
  if (
    !linkTarget ||
    linkTarget.includes("\0") ||
    isWindowsDriveRelative(linkTarget)
  ) {
    return null;
  }
  if (path.isAbsolute(linkTarget)) {
    const splitTarget = splitRawPath(linkTarget);
    if (!splitTarget.root) return null;
    queue.unshift(...splitTarget.segments);
    return splitTarget.root;
  }
  const relSegments = linkTarget
    .split(/[\\/]+/)
    .filter((part) => part.length > 0);
  queue.unshift(...relSegments);
  return current;
}

// Resolves `rawCandidate` relative to `canonicalRoot`, walking every segment with `lstatSync`
// and `readlinkSync` BEFORE evaluating `..` so symlinks or junctions cannot escape the workspace.
export function isPathWithinWorkspace(canonicalRoot, rawCandidate) {
  if (
    typeof rawCandidate !== "string" ||
    rawCandidate.length === 0 ||
    rawCandidate.includes("\0") ||
    isWindowsDriveRelative(rawCandidate)
  ) {
    return false;
  }
  let current;
  let queue;
  if (path.isAbsolute(rawCandidate)) {
    const initial = splitRawPath(rawCandidate);
    if (!initial.root) return false;
    current = initial.root;
    queue = [...initial.segments];
  } else {
    current = canonicalRoot;
    queue = rawCandidate.split(/[\\/]+/).filter((part) => part.length > 0);
  }
  let missingDepth = 0;
  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift();
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
      if (missingDepth > 0) {
        missingDepth -= 1;
      } else {
        try {
          current = fs.realpathSync(current);
        } catch {
          return false;
        }
      }
      continue;
    }
    if (missingDepth > 0) {
      current = appendRawSegment(current, segment);
      missingDepth += 1;
      continue;
    }
    const next = appendRawSegment(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(next);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        current = next;
        missingDepth = 1;
        continue;
      }
      return false;
    }
    if (stat.isSymbolicLink()) {
      if (hops >= MAX_SYMLINK_HOPS) return false;
      hops += 1;
      current = expandSymlinkIntoQueue(next, current, queue);
      if (current === null) return false;
      continue;
    }
    try {
      current = fs.realpathSync(next);
    } catch {
      return false;
    }
  }
  return isWithinCanonicalRoot(canonicalRoot, current);
}

// Verifies every declared file-edit target resolves strictly inside the canonical workspace root.
function areAllTargetsWithinWorkspace(workspaceDir, input) {
  let canonicalRoot;
  try {
    canonicalRoot = fs.realpathSync(workspaceDir);
  } catch {
    return false;
  }
  const targets = collectInputPaths(input);
  if (targets.length === 0) return false;
  return targets.every((target) =>
    isPathWithinWorkspace(canonicalRoot, target),
  );
}

// Registers Pamu's 4-tier `tool_call` permission gate and dynamically registers MCP tools.
export default async function activate(pi) {
  const mode = resolvePermissionMode();
  const readOnlyInternalMcpTools = new Set();
  const activeClients = [];

  const cleanupClients = () => {
    for (const client of activeClients) {
      client.close();
    }
  };
  if (typeof pi?.on === "function") {
    pi.on("session_shutdown", cleanupClients);
  }
  process.once("exit", cleanupClients);

  pi.on("tool_call", async (event, context) => {
    const toolName = String(event?.toolName || "")
      .trim()
      .toLowerCase();
    if (
      READ_ONLY_TOOLS.has(toolName) ||
      readOnlyInternalMcpTools.has(toolName)
    ) {
      return;
    }
    if (mode === "full_access") {
      return;
    }
    if (mode === "read_only") {
      return {
        block: true,
        reason: "Blocked by Pamu Read-Only permission mode.",
      };
    }
    if (mode === "auto_edit" && FILE_EDIT_TOOLS.has(toolName)) {
      const workspaceDir =
        (process.env[WORKSPACE_ROOT_ENV] || "").trim() ||
        (context && typeof context.cwd === "string"
          ? context.cwd
          : process.cwd());
      if (areAllTargetsWithinWorkspace(workspaceDir, event.input)) {
        return;
      }
    }

    const approved = await context.ui.confirm(
      event.toolName,
      formatToolInput(event.input),
      { signal: context.signal },
    );
    if (!approved) {
      return {
        block: true,
        reason: "The user declined this tool call in Pamu.",
      };
    }
  });

  await discoverAndRegisterMcpTools(
    pi,
    readOnlyInternalMcpTools,
    activeClients,
  );
}
