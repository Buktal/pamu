/**
 * Collects production Rust (`cargo metadata`) and JavaScript (`apps/desktop`, `packages/contracts`,
 * `core/adapters/claude/bridge`) dependency licenses, enforces an explicit SPDX allowlist, and
 * generates or verifies the root `THIRD-PARTY-NOTICES.md` file deterministically.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const NOTICES_FILENAME = "THIRD-PARTY-NOTICES.md";

/** Canonical permissive / weak-copyleft SPDX tokens approved for Pamu production dependencies. */
export const ALLOWED_SPDX_IDENTIFIERS = new Set([
  "0BSD",
  "Apache-2.0",
  "Apache-2.0 WITH LLVM-exception",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "BlueOak-1.0.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "MPL-2.0",
  "OFL-1.1",
  "Unicode-3.0",
  "Unlicense",
  "Zlib",
]);

/** Explicit reviewed non-SPDX license exceptions, verified for non-staleness on every check. */
export const REVIEWED_PACKAGE_LICENSES = {
  "js:@anthropic-ai/claude-agent-sdk": {
    expectedRaw: "SEE LICENSE IN README.md",
    label:
      "Anthropic Commercial Terms of Service (bundled Claude Agent SDK bridge)",
    url: "https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk",
  },
};

const JS_PRODUCTION_ROOTS = [
  "apps/desktop",
  "packages/contracts",
  "core/adapters/claude/bridge",
];

const EXCLUDED_RUST_WORKSPACE_CRATES = new Set(["pamu-runtime-testing"]);

const NORMALIZED_TOKEN_MAP = new Map(
  [...ALLOWED_SPDX_IDENTIFIERS].map((id) => [id.toLowerCase(), id]),
);

// Normalizes a single SPDX token (including casing variants like `apache-2.0`) for allowlist matching.
export function normalizeSpdxToken(rawToken) {
  const trimmed = rawToken.trim().replace(/\s+/g, " ");
  return NORMALIZED_TOKEN_MAP.get(trimmed.toLowerCase()) ?? trimmed;
}

// Tokenizes an SPDX expression into parentheses, `AND`/`OR` operators (treating Cargo `/` as `OR`), and license IDs.
function tokenizeSpdxExpression(expression) {
  const tokens = [];
  let index = 0;
  while (index < expression.length) {
    const ch = expression[index];
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === "(" || ch === ")") {
      tokens.push({ kind: ch, value: ch });
      index += 1;
      continue;
    }
    if (ch === "/") {
      tokens.push({ kind: "OR", value: "OR" });
      index += 1;
      continue;
    }
    const start = index;
    while (index < expression.length && !/[\s()/]/.test(expression[index])) {
      index += 1;
    }
    const word = expression.slice(start, index);
    if (word === "OR" || word === "AND") {
      tokens.push({ kind: word, value: word });
    } else if (word === "WITH" && tokens.length > 0) {
      // Combine `<id> WITH <exception>` into a single license token.
      const prev = tokens[tokens.length - 1];
      while (index < expression.length && /\s/.test(expression[index])) {
        index += 1;
      }
      const excStart = index;
      while (index < expression.length && !/[\s()/]/.test(expression[index])) {
        index += 1;
      }
      const exception = expression.slice(excStart, index);
      if (prev && prev.kind === "ID" && exception) {
        prev.value = `${prev.value} WITH ${exception}`;
      } else {
        tokens.push({ kind: "ID", value: `${word} ${exception}`.trim() });
      }
    } else {
      tokens.push({ kind: "ID", value: word });
    }
  }
  return tokens;
}

// Evaluates a parsed SPDX expression against `allowedSet` (`OR` succeeds if any branch passes; `AND` requires all).
export function isAllowedLicenseExpression(
  expression,
  allowedSet = ALLOWED_SPDX_IDENTIFIERS,
) {
  if (typeof expression !== "string" || expression.trim().length === 0) {
    return false;
  }
  const tokens = tokenizeSpdxExpression(expression.trim());
  if (tokens.length === 0) return false;
  const normalizedAllowed = new Set(
    [...allowedSet].map((id) => id.toLowerCase()),
  );
  let pos = 0;

  // Parses `OR`-separated license clauses, succeeding if any branch is permitted.
  function parseOr() {
    let left = parseAnd();
    while (pos < tokens.length && tokens[pos].kind === "OR") {
      pos += 1;
      const right = parseAnd();
      left = left || right;
    }
    return left;
  }

  // Parses `AND`-separated license clauses, requiring every branch to be permitted.
  function parseAnd() {
    let left = parsePrimary();
    while (pos < tokens.length && tokens[pos].kind === "AND") {
      pos += 1;
      const right = parsePrimary();
      left = left && right;
    }
    return left;
  }

  // Parses a single parenthesized group or SPDX license identifier token.
  function parsePrimary() {
    const token = tokens[pos];
    if (!token)
      throw new Error(`Unexpected end of license expression: ${expression}`);
    if (token.kind === "(") {
      pos += 1;
      const inner = parseOr();
      if (tokens[pos]?.kind !== ")") {
        throw new Error(
          `Unclosed parenthesis in license expression: ${expression}`,
        );
      }
      pos += 1;
      return inner;
    }
    if (token.kind === "ID") {
      pos += 1;
      return normalizedAllowed.has(
        normalizeSpdxToken(token.value).toLowerCase(),
      );
    }
    throw new Error(
      `Unexpected token "${token.value}" in license expression: ${expression}`,
    );
  }

  try {
    const allowed = parseOr();
    return pos === tokens.length && allowed;
  } catch {
    return false;
  }
}

// Collects transitive production Rust crate metadata via `cargo metadata --locked --format-version 1`.
export function collectRustProductionDeps(rootDir) {
  const raw = execFileSync(
    "cargo",
    ["metadata", "--locked", "--format-version", "1"],
    {
      cwd: rootDir,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const meta = JSON.parse(raw);
  const pkgById = new Map(meta.packages.map((pkg) => [pkg.id, pkg]));
  const nodeById = new Map(meta.resolve.nodes.map((node) => [node.id, node]));
  const workspaceSet = new Set(meta.workspace_members);
  const visited = new Set();
  const queue = meta.workspace_members.filter((id) => {
    const name = pkgById.get(id)?.name;
    return name && !EXCLUDED_RUST_WORKSPACE_CRATES.has(name);
  });

  while (queue.length > 0) {
    const id = queue.shift();
    if (!id || visited.has(id)) continue;
    visited.add(id);
    const node = nodeById.get(id);
    if (!node) continue;
    for (const dep of node.deps) {
      const isProd = dep.dep_kinds.some(
        (kind) => kind.kind === null || kind.kind === "build",
      );
      if (isProd && !visited.has(dep.pkg)) {
        queue.push(dep.pkg);
      }
    }
  }

  const results = [];
  for (const id of visited) {
    if (workspaceSet.has(id)) continue;
    const pkg = pkgById.get(id);
    if (!pkg) continue;
    results.push({
      ecosystem: "rust",
      name: pkg.name,
      version: pkg.version,
      license: pkg.license ?? "",
      source:
        pkg.repository ||
        pkg.homepage ||
        `https://crates.io/crates/${pkg.name}`,
    });
  }
  return results.sort(compareEntries);
}

// Resolves a package's `package.json` by walking `node_modules` upward from `startDir`.
function resolveInstalledPackageJson(name, startDir) {
  let dir = startDir;
  while (true) {
    const candidate = path.join(dir, "node_modules", name, "package.json");
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Extracts a normalized license string from a parsed npm `package.json` manifest.
function readNpmLicenseField(pkg) {
  if (typeof pkg.license === "string") return pkg.license.trim();
  if (pkg.license && typeof pkg.license.type === "string") {
    return pkg.license.type.trim();
  }
  if (Array.isArray(pkg.licenses)) {
    return pkg.licenses
      .map((entry) => (typeof entry === "string" ? entry : (entry?.type ?? "")))
      .filter(Boolean)
      .join(" OR ");
  }
  return "";
}

// Extracts a canonical source URL from a parsed npm `package.json` manifest.
function readNpmSourceUrl(pkg) {
  const repo =
    typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  if (typeof repo === "string" && repo.trim().length > 0) {
    return repo
      .trim()
      .replace(/^git\+/, "")
      .replace(/\.git$/, "")
      .replace(/^git:\/\//, "https://")
      .replace(/^ssh:\/\/git@github\.com\//, "https://github.com/");
  }
  if (typeof pkg.homepage === "string" && pkg.homepage.trim().length > 0) {
    return pkg.homepage.trim();
  }
  return `https://www.npmjs.com/package/${pkg.name}`;
}

// Collects transitive production JavaScript packages from the declared runtime workspace roots.
export function collectJsProductionDeps(rootDir) {
  const seen = new Map();
  const missing = [];

  for (const relRoot of JS_PRODUCTION_ROOTS) {
    const absRoot = path.resolve(rootDir, relRoot);
    const manifestPath = path.join(absRoot, "package.json");
    if (!fs.existsSync(manifestPath)) continue;
    const rootPkg = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    const realRoot = fs.realpathSync(absRoot);
    const queue = Object.keys(rootPkg.dependencies ?? {}).map((name) => ({
      name,
      fromDir: realRoot,
    }));

    while (queue.length > 0) {
      const item = queue.shift();
      if (!item || item.name.startsWith("@pamu/")) continue;
      const pkgJsonPath = resolveInstalledPackageJson(item.name, item.fromDir);
      if (!pkgJsonPath) {
        missing.push(
          `${item.name} (from ${path.relative(rootDir, item.fromDir)})`,
        );
        continue;
      }
      const realPkgDir = fs.realpathSync(path.dirname(pkgJsonPath));
      const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
      const key = `${pkg.name}@${pkg.version}`;
      if (seen.has(key)) continue;
      seen.set(key, {
        ecosystem: "js",
        name: pkg.name,
        version: pkg.version,
        license: readNpmLicenseField(pkg),
        source: readNpmSourceUrl(pkg),
      });
      for (const depName of Object.keys(pkg.dependencies ?? {})) {
        queue.push({ name: depName, fromDir: realPkgDir });
      }
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Unresolved JavaScript production dependencies (run bun install and bun run build:claude first): ${missing.slice(0, 8).join(", ")}`,
    );
  }

  return [...seen.values()].sort(compareEntries);
}

// Orders dependency entries deterministically by name then version using ASCII code-point order.
function compareEntries(a, b) {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.version !== b.version) return a.version < b.version ? -1 : 1;
  return 0;
}

// Validates every production dependency against the SPDX allowlist and reviewed exception map.
export function validateDependencies(entries) {
  const violations = [];
  const matchedExceptions = new Set();

  for (const entry of entries) {
    const exceptionKey = `${entry.ecosystem}:${entry.name}`;
    const exception = REVIEWED_PACKAGE_LICENSES[exceptionKey];
    if (exception) {
      matchedExceptions.add(exceptionKey);
      if (entry.license !== exception.expectedRaw) {
        violations.push(
          `${entry.ecosystem}:${entry.name}@${entry.version} expected reviewed license "${exception.expectedRaw}" but found "${entry.license}"`,
        );
      }
      continue;
    }
    if (!isAllowedLicenseExpression(entry.license)) {
      violations.push(
        `${entry.ecosystem}:${entry.name}@${entry.version} has disallowed or missing license "${entry.license || "(missing)"}"`,
      );
    }
  }

  for (const exceptionKey of Object.keys(REVIEWED_PACKAGE_LICENSES)) {
    if (!matchedExceptions.has(exceptionKey)) {
      violations.push(
        `Stale reviewed license exception "${exceptionKey}" no longer appears in production dependencies`,
      );
    }
  }

  return { ok: violations.length === 0, violations };
}

// Formats a display license label for a dependency entry, applying reviewed exception descriptions.
function formatEntryLicense(entry) {
  const exception =
    REVIEWED_PACKAGE_LICENSES[`${entry.ecosystem}:${entry.name}`];
  if (exception) return exception.label;
  return entry.license
    .split(/(\s+(?:OR|AND)\s+|\s*\/\s*|[()])/)
    .map((part) => {
      const trimmed = part.trim();
      if (
        !trimmed ||
        trimmed === "OR" ||
        trimmed === "AND" ||
        trimmed === "/" ||
        trimmed === "(" ||
        trimmed === ")"
      ) {
        return trimmed === "/" ? " OR " : part;
      }
      return normalizeSpdxToken(part);
    })
    .join("")
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .trim();
}

// Renders deterministic LF-normalized `THIRD-PARTY-NOTICES.md` content from sorted dependency lists.
export function renderThirdPartyNotices(rustDeps, jsDeps) {
  const lines = [
    "# Third-Party Notices",
    "",
    "This file is automatically generated by `node scripts/check-licenses.mjs --write` from Pamu's locked Rust (`Cargo.lock` via `cargo metadata`) and JavaScript (`apps/desktop`, `packages/contracts`, `core/adapters/claude/bridge`) production dependency graphs.",
    "",
    "Pamu first-party source code is licensed under the root [LICENSE](LICENSE). Each third-party component listed below remains subject to its own copyright and license terms.",
    "",
    `- **Rust production crates**: ${rustDeps.length}`,
    `- **JavaScript production packages**: ${jsDeps.length}`,
    "",
    "## Reviewed Non-SPDX Exceptions",
    "",
    "| Component | License / Terms | Reference |",
    "| --- | --- | --- |",
  ];

  for (const [key, info] of Object.entries(REVIEWED_PACKAGE_LICENSES).sort()) {
    lines.push(`| \`${key}\` | ${info.label} | ${info.url} |`);
  }

  lines.push(
    "",
    "## Rust Production Crates",
    "",
    "| Crate | Version | License | Source |",
    "| --- | --- | --- | --- |",
  );
  for (const dep of rustDeps) {
    lines.push(
      `| \`${dep.name}\` | \`${dep.version}\` | ${formatEntryLicense(dep)} | ${dep.source} |`,
    );
  }

  lines.push(
    "",
    "## JavaScript Production Packages",
    "",
    "| Package | Version | License | Source |",
    "| --- | --- | --- | --- |",
  );
  for (const dep of jsDeps) {
    lines.push(
      `| \`${dep.name}\` | \`${dep.version}\` | ${formatEntryLicense(dep)} | ${dep.source} |`,
    );
  }

  lines.push("");
  return lines.join("\n");
}

// Executes `--write` (regenerate notices) or `--check` (policy + drift verification).
function runCli() {
  const rootDir = process.cwd();
  const mode = process.argv.includes("--write") ? "write" : "check";
  const rustDeps = collectRustProductionDeps(rootDir);
  const jsDeps = collectJsProductionDeps(rootDir);
  const allDeps = [...rustDeps, ...jsDeps];

  const audit = validateDependencies(allDeps);
  if (!audit.ok) {
    console.error("Third-party license policy check failed:");
    for (const violation of audit.violations) {
      console.error(`  - ${violation}`);
    }
    process.exit(1);
  }

  const expectedContent = renderThirdPartyNotices(rustDeps, jsDeps);
  const noticesPath = path.join(rootDir, NOTICES_FILENAME);

  if (mode === "write") {
    fs.writeFileSync(noticesPath, expectedContent, "utf8");
    console.log(
      `Generated ${NOTICES_FILENAME} (${rustDeps.length} Rust crates, ${jsDeps.length} JavaScript packages).`,
    );
    return;
  }

  if (!fs.existsSync(noticesPath)) {
    console.error(
      `Missing ${NOTICES_FILENAME}. Run \`bun run licenses:generate\` to create it.`,
    );
    process.exit(1);
  }

  const actualContent = fs
    .readFileSync(noticesPath, "utf8")
    .replace(/\r\n/g, "\n");
  if (actualContent !== expectedContent) {
    console.error(
      `${NOTICES_FILENAME} is out of date. Run \`bun run licenses:generate\` and commit the updated file.`,
    );
    process.exit(1);
  }

  console.log(
    `Third-party license check passed (${rustDeps.length} Rust crates, ${jsDeps.length} JavaScript packages).`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  runCli();
}
