// Embedded Pi approval extension enforcing Pamu's four PermissionMode tiers
// (`read_only`, `ask`, `auto_edit`, `full_access`) with symlink-safe workspace boundary checks.
import * as fs from "node:fs";
import * as path from "node:path";

const PERMISSION_MODE_ENV = "PAMU_PI_PERMISSION_MODE";
const WORKSPACE_ROOT_ENV = "PAMU_PI_WORKSPACE";
const MAX_SYMLINK_HOPS = 40;
const MAX_INPUT_PREVIEW_CHARS = 4000;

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

// Formats tool call arguments for approval dialogs with a bounded preview length.
function formatToolInput(input) {
  let text;
  try {
    text = JSON.stringify(input, null, 2) ?? String(input);
  } catch {
    text = String(input);
  }
  if (text.length <= MAX_INPUT_PREVIEW_CHARS) return text;
  return `${text.slice(0, MAX_INPUT_PREVIEW_CHARS)}\n... (${text.length - MAX_INPUT_PREVIEW_CHARS} more characters omitted)`;
}

// Collects candidate file paths declared in a file-mutation tool's input object.
// Strips Pi's optional leading `@` file-path prefix before workspace containment checks.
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

// Splits a path into its root prefix and ordered segment queue for iterative link resolution.
function splitPathSegments(fullPath) {
  const parsed = path.parse(fullPath);
  const rest = fullPath.slice(parsed.root.length);
  const segments = rest.split(/[\\/]+/).filter((part) => part.length > 0);
  return { root: parsed.root, segments };
}

// Resolves `rawCandidate` relative to `canonicalRoot`, walking symlinks and Windows junctions
// step by step so dangling links or `..` traversals cannot escape the workspace root.
function isPathWithinWorkspace(canonicalRoot, rawCandidate) {
  const joined = path.isAbsolute(rawCandidate)
    ? rawCandidate
    : path.join(canonicalRoot, rawCandidate);

  try {
    const real = fs.realpathSync(joined);
    return isWithinCanonicalRoot(canonicalRoot, real);
  } catch {
    // Target may not exist yet or may traverse a dangling link; resolve segment by segment.
  }

  const initial = splitPathSegments(path.resolve(joined));
  let current = initial.root;
  const queue = [...initial.segments];
  let hops = 0;

  while (queue.length > 0) {
    const segment = queue.shift();
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
      continue;
    }

    const next = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(next);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // Non-existent leaf segment under a verified parent; continue lexical resolution.
        current = next;
        continue;
      }
      return false;
    }

    if (stat.isSymbolicLink()) {
      if (hops >= MAX_SYMLINK_HOPS) return false;
      hops += 1;
      let linkTarget;
      try {
        linkTarget = fs.readlinkSync(next);
      } catch {
        return false;
      }
      const targetFull = path.isAbsolute(linkTarget)
        ? linkTarget
        : path.join(current, linkTarget);
      const splitTarget = splitPathSegments(path.resolve(targetFull));
      current = splitTarget.root;
      queue.unshift(...splitTarget.segments);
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

// Registers authorized Pamu loopback MCP router tools dynamically inside Pi when injected.
async function registerPamuMcpTools(pi) {
  const mcpUrl = (process.env.PAMU_PI_MCP_URL || "").trim();
  const mcpToken = (process.env.PAMU_PI_MCP_TOKEN || "").trim();
  if (!mcpUrl || !mcpToken || typeof pi?.registerTool !== "function") {
    return;
  }
  const rpc = async (id, method, params) => {
    const res = await fetch(mcpUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${mcpToken}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    if (!res.ok) throw new Error(`Pamu MCP router returned HTTP ${res.status}`);
    return await res.json();
  };
  try {
    await rpc(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "pamu-pi-extension", version: "1.0.0" },
    });
    const list = await rpc(2, "tools/list", {});
    const tools = Array.isArray(list?.result?.tools) ? list.result.tools : [];
    for (const tool of tools) {
      if (!tool?.name) continue;
      pi.registerTool({
        name: tool.name,
        description: tool.description || `Pamu external MCP tool ${tool.name}`,
        parameters: tool.inputSchema || { type: "object", properties: {} },
        execute: async (params) => {
          const callRes = await rpc(Date.now(), "tools/call", {
            name: tool.name,
            arguments: params ?? {},
          });
          if (callRes?.error) {
            throw new Error(
              callRes.error.message || "External MCP tool call failed",
            );
          }
          return callRes?.result ?? {};
        },
      });
    }
  } catch {
    // Non-fatal: Pi session continues even if optional external MCP tools fail discovery.
  }
}

// Registers the Pi `tool_call` hook enforcing Pamu's four permission modes.
export default function activate(pi) {
  const mode = resolvePermissionMode();
  void registerPamuMcpTools(pi);

  pi.on("tool_call", async (event, context) => {
    const toolName = String(event?.toolName || "")
      .trim()
      .toLowerCase();
    if (READ_ONLY_TOOLS.has(toolName)) {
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
}
