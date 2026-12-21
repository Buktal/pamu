/**
 * Shared filesystem helpers and Rust lexical/baseline parsers for bidirectional
 * contract and IPC symmetry checks.
 *
 * Mirrored Rust sources:
 * - `ProviderDriverKind` & `ProviderAccentColor`: `core/provider-api/src/instances/mod.rs`
 */
import fs from "node:fs";
import path from "node:path";

export const RUST_INSTANCES_REL = "core/provider-api/src/instances/mod.rs";

export const DRIVER_VARIANT_TO_KEY = {
  Claude: "claude",
  Codex: "codex",
  Antigravity: "antigravity",
  OpenCode: "opencode",
  Pi: "pi",
  Acp: "acp",
};

// Converts a filesystem path into a POSIX-style path relative to `rootDir`.
export function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

// Recursively collects files matching `predicate` while skipping excluded directories.
export function walkMatchingFiles(dir, predicate, skipDirNames) {
  if (!fs.existsSync(dir)) return [];
  const results = [];
  const entries = fs
    .readdirSync(dir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (skipDirNames.has(entry.name)) continue;
      results.push(...walkMatchingFiles(full, predicate, skipDirNames));
    } else if (entry.isFile() && predicate(entry.name, full)) {
      results.push(full);
    }
  }
  return results;
}

// Converts a Rust `snake_case` field identifier into its `camelCase` TypeScript contract key.
function snakeToCamel(name) {
  return name.replace(/_([a-z])/g, (_, ch) => ch.toUpperCase());
}

// Returns a blanked replacement string that preserves every newline character in `slice`.
function maskPreservingNewlines(slice) {
  return slice.replace(/[^\n]/g, " ");
}

// Matches a Rust raw string (`r"..."`, `r#"..."#`, `br#"..."#`, `cr#"..."#`) starting at `index`.
function matchRustRawStringEnd(content, index) {
  let cursor = index;
  const ch = content[cursor];
  if ((ch === "b" || ch === "c") && content[cursor + 1] === "r") {
    cursor += 2;
  } else if (ch === "r") {
    cursor += 1;
  } else {
    return -1;
  }
  if (index > 0 && /[A-Za-z0-9_]/.test(content[index - 1])) return -1;

  let hashes = 0;
  while (content[cursor] === "#") {
    hashes += 1;
    cursor += 1;
  }
  if (content[cursor] !== '"') return -1;
  cursor += 1;

  const closing = `"${"#".repeat(hashes)}`;
  const closePos = content.indexOf(closing, cursor);
  return closePos === -1 ? content.length : closePos + closing.length;
}

// Matches a Rust char or byte-char literal (`'"'`, `'\''`, `'\u{22}'`, `b'"'`) without matching lifetimes.
function matchRustCharLiteralEnd(content, index) {
  let cursor = index;
  if (content[cursor] === "b" && content[cursor + 1] === "'") {
    if (index > 0 && /[A-Za-z0-9_]/.test(content[index - 1])) return -1;
    cursor += 1;
  }
  if (content[cursor] !== "'") return -1;
  const next = content[cursor + 1];
  if (!next || next === "\n" || next === "'") return -1;

  if (next === "\\") {
    let scan = cursor + 3;
    const limit = Math.min(content.length, cursor + 14);
    while (scan < limit && content[scan] !== "\n") {
      if (content[scan] === "'") return scan + 1;
      scan += 1;
    }
    return -1;
  }
  const charLen = (content.codePointAt(cursor + 1) ?? 0) > 0xffff ? 2 : 1;
  return content[cursor + 1 + charLen] === "'" ? cursor + 2 + charLen : -1;
}

// Consumes a nested Rust block comment starting at `index` and returns the end index.
function matchRustBlockCommentEnd(content, index) {
  let cursor = index + 2;
  let depth = 1;
  while (cursor < content.length && depth > 0) {
    if (content[cursor] === "/" && content[cursor + 1] === "*") {
      depth += 1;
      cursor += 2;
    } else if (content[cursor] === "*" && content[cursor + 1] === "/") {
      depth -= 1;
      cursor += 2;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

// Consumes a standard Rust double-quoted string starting at `index` and returns the end index.
function matchRustQuotedStringEnd(content, index) {
  let cursor = index + 1;
  while (cursor < content.length) {
    if (content[cursor] === "\\" && cursor + 1 < content.length) {
      cursor += 2;
    } else if (content[cursor] === '"') {
      return cursor + 1;
    } else {
      cursor += 1;
    }
  }
  return content.length;
}

// Strips Rust comments, char literals, raw strings, and quoted strings while preserving line numbers.
export function stripRustCommentsAndStrings(content) {
  const parts = [];
  let i = 0;

  while (i < content.length) {
    const ch = content[i];
    const next = content[i + 1];
    let end = -1;

    if (ch === "/" && next === "/") {
      const nl = content.indexOf("\n", i + 2);
      end = nl === -1 ? content.length : nl;
    } else if (ch === "/" && next === "*") {
      end = matchRustBlockCommentEnd(content, i);
    } else {
      end = matchRustRawStringEnd(content, i);
      if (end === -1) end = matchRustCharLiteralEnd(content, i);
      if (
        end === -1 &&
        (ch === "b" || ch === "c") &&
        next === '"' &&
        (i === 0 || !/[A-Za-z0-9_]/.test(content[i - 1]))
      ) {
        end = matchRustQuotedStringEnd(content, i + 1);
      }
      if (end === -1 && ch === '"') end = matchRustQuotedStringEnd(content, i);
    }

    if (end !== -1) {
      parts.push(maskPreservingNewlines(content.slice(i, end)));
      i = end;
    } else {
      parts.push(ch);
      i += 1;
    }
  }

  return parts.join("");
}

// Extracts ordered Tauri IPC command names and duplicate diagnostics from `src-tauri/src/lib.rs`.
export function extractRegisteredRustCommands(libSource) {
  const cleaned = stripRustCommentsAndStrings(libSource);
  const macroMatch = cleaned.match(/tauri::generate_handler!\s*\[/);
  if (!macroMatch || macroMatch.index === undefined) {
    return { commands: new Set(), duplicates: [], missingMacro: true };
  }

  const bodyStart = macroMatch.index + macroMatch[0].length;
  let depth = 1;
  let bodyEnd = -1;
  for (let i = bodyStart; i < cleaned.length; i += 1) {
    if (cleaned[i] === "[") depth += 1;
    else if (cleaned[i] === "]") {
      depth -= 1;
      if (depth === 0) {
        bodyEnd = i;
        break;
      }
    }
  }
  if (bodyEnd === -1) {
    return { commands: new Set(), duplicates: [], missingMacro: true };
  }

  const commands = new Set();
  const duplicates = [];
  const body = cleaned
    .slice(bodyStart, bodyEnd)
    .replace(/#\[[^\]]*\]/g, (m) => maskPreservingNewlines(m));

  for (const match of body.matchAll(/([A-Za-z_][A-Za-z0-9_:]*)(\s*,|\s*$)/g)) {
    const segments = match[1].split("::").filter(Boolean);
    const cmdName = segments[segments.length - 1];
    if (!cmdName) continue;
    const line = cleaned
      .slice(0, bodyStart + (match.index ?? 0))
      .split("\n").length;
    if (commands.has(cmdName)) duplicates.push({ command: cmdName, line });
    commands.add(cmdName);
  }

  return { commands, duplicates, missingMacro: false };
}

// Evaluates a simple Rust literal expression used in `ProviderCapabilities` constants.
function parseRustCapabilityValue(rawExpr, mibValue) {
  const expr = rawExpr.trim();
  if (expr === "true") return true;
  if (expr === "false") return false;
  if (expr === "None") return null;

  const someMatch = expr.match(/^Some\((.+)\)$/);
  if (someMatch) {
    const inner = someMatch[1].trim();
    const multMatch = inner.match(/^(\d[\d_]*)\s*\*\s*MIB$/);
    if (multMatch) {
      return Number(multMatch[1].replaceAll("_", "")) * mibValue;
    }
    if (/^\d[\d_]*$/.test(inner)) {
      return Number(inner.replaceAll("_", ""));
    }
  }
  throw new Error(`Unsupported Rust capability value expression: ${rawExpr}`);
}

// Extracts Rust single-source driver accent colors and baseline capabilities from `instances/mod.rs`.
export function parseRustDriverBaselines(source) {
  const cleaned = stripRustCommentsAndStrings(source);
  const mibValue = 1024 * 1024;

  const accentBlock = cleaned.match(
    /fn\s+default_accent_color\s*\(\s*self\s*\)\s*->\s*ProviderAccentColor\s*\{\s*match\s+self\s*\{([\s\S]*?)\}\s*\}/,
  );
  if (!accentBlock) {
    throw new Error(
      `Could not locate ProviderDriverKind::default_accent_color in ${RUST_INSTANCES_REL}`,
    );
  }

  const accents = {};
  for (const match of accentBlock[1].matchAll(
    /Self::(\w+)\s*=>\s*ProviderAccentColor::(\w+)/g,
  )) {
    const driverKey = DRIVER_VARIANT_TO_KEY[match[1]];
    if (!driverKey) {
      throw new Error(
        `Unknown ProviderDriverKind variant "${match[1]}" in default_accent_color`,
      );
    }
    accents[driverKey] = match[2].toLowerCase();
  }

  const constCapsByName = new Map();
  for (const match of cleaned.matchAll(
    /const\s+([A-Z0-9_]+)\s*:\s*ProviderCapabilities\s*=\s*ProviderCapabilities\s*\{([\s\S]*?)\};/g,
  )) {
    const caps = {};
    for (const field of match[2].matchAll(/([a-z0-9_]+)\s*:\s*([^,\n}]+)/g)) {
      caps[snakeToCamel(field[1])] = parseRustCapabilityValue(
        field[2],
        mibValue,
      );
    }
    constCapsByName.set(match[1], caps);
  }

  const baselineBlock = cleaned.match(
    /fn\s+baseline_capabilities\s*\(\s*self\s*\)\s*->\s*ProviderCapabilities\s*\{\s*match\s+self\s*\{([\s\S]*?)\}\s*\}/,
  );
  if (!baselineBlock) {
    throw new Error(
      `Could not locate ProviderDriverKind::baseline_capabilities in ${RUST_INSTANCES_REL}`,
    );
  }

  const capabilities = {};
  for (const match of baselineBlock[1].matchAll(
    /Self::(\w+)\s*=>\s*([A-Z0-9_]+)/g,
  )) {
    const driverKey = DRIVER_VARIANT_TO_KEY[match[1]];
    if (!driverKey) {
      throw new Error(
        `Unknown ProviderDriverKind variant "${match[1]}" in baseline_capabilities`,
      );
    }
    const parsedCaps = constCapsByName.get(match[2]);
    if (!parsedCaps) {
      throw new Error(
        `Missing ProviderCapabilities constant "${match[2]}" referenced by Self::${match[1]}`,
      );
    }
    capabilities[driverKey] = parsedCaps;
  }

  return { accents, capabilities };
}
