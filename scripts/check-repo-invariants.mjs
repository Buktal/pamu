// Thin repository meta-invariant gate (zero TypeScript compiler API).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

export const MAX_PROD_LINES = 800;
export const MAX_DIR_FILES = 15;

const ALLOWED_DTS = new Set(["apps/desktop/ui/vite-env.d.ts"]);
const PROD_SOURCE_EXT = /\.(?:ts|tsx|rs|js|mjs|css)$/;
const TS_TEST_FILE = /(?:\.(?:test|spec)|^testing)\.(?:ts|tsx|js|mjs)$/;
const RUST_PROD_PREFIX =
  /^(?:core\/(?:[^/]+\/){1,2}|apps\/desktop\/src-tauri\/|xtask\/)src\//;
const TS_PROD_PREFIX =
  /^(?:apps\/desktop\/ui\/|packages\/[^/]+\/src\/|scripts\/)/;
const TS_PACKAGE_NON_TEST = /^packages\/[^/]+\/(?!test\/)/;
const TS_SKIP_PREFIX =
  /^(?:apps\/desktop\/ui\/components\/ui\/|packages\/contracts\/|scripts\/test\/)/;
const RUST_TEST_EXEMPT = /(?:^|\/)tests\.rs$|\/contracts_export(?:\/|\.rs$)/;
const RUST_NONSTANDARD_TEST_FILE = /_tests\.rs$/;

const ALLOWED_USER_SEGMENTS =
  /^(?:alice|bob|charlie|dev|demo|user|username|you|yourname|me|test|tester|example|sample|runner|runneradmin|github|ci|admin|owner|pamu|foo|bar|someone|name|work|home|personal|u|<[^>]+>|\$\{?\w+\}?|%\w+%|张三|李四)$/i;
const ALLOWED_DRIVE_SEGMENTS =
  /^(?:repo|repos|work|worktrees|pamuworktrees|oldworktrees|wt|exports|movedrepo|new|project|projects|stranger|users|tmp|temp|example|demo|test|app|src|data|definitely-missing(?:-tool\.exe)?)$/i;
const USER_HOME_RE =
  /(?:^|[\s"'`(]|file:\/\/\/)((?:[A-Za-z]:[/\\]Users[/\\]|\/(?:Users|home)\/)([^/\\\s"'`,;)>\]}]+))/g;
const DRIVE_PATH_RE =
  /(?:^|[\s"'`(]|file:\/\/\/)([D-Zd-z]:[\\/])([^/\\\s"'`,;)>\]}]+)/g;
const PRIVATE_HOST_RE =
  /(?:\b[a-z0-9-]+\.ts\.net\b|\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b|(?:hostname\(\)|COMPUTERNAME|process\.env\.HOSTNAME)\s*={2,3}\s*["'])/i;
const LOCAL_WORKSPACE_REF_RE =
  /(?<![A-Za-z0-9_])\.(?:local\/(?!share\b|bin\b)|references\/)/;

const isConcreteAdapter = (name) => /^pamu-adapter-(?!support$)/.test(name);
const runCommand = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: "utf8" });

// Strips // and /* */ JSONC comments while preserving string literals untouched.
function parseJsonc(raw) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === "/" && next === "/") {
      while (i < raw.length && raw[i] !== "\n") i += 1;
      if (i < raw.length) out += "\n";
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i += 1;
      i += 1;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out);
}

// Collects all transitive workspace dependencies reachable via non-dev edges from `start`.
function collectReachable(start, adjacency) {
  const visited = new Set();
  const stack = [...(adjacency.get(start) ?? [])];
  while (stack.length > 0) {
    const current = stack.pop();
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of adjacency.get(current) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return visited;
}

// Enforces transitive Cargo workspace dependency layering, dev-only test crates, xtask isolation, and acyclicity.
export function checkCargoGraph(packages, violations) {
  const workspaceSet = new Set(packages.map((pkg) => pkg.name));
  const nonDevAdj = new Map(packages.map((pkg) => [pkg.name, []]));
  const record = (msg) => violations.push(`Cargo.toml [cargo-graph] ${msg}`);

  for (const { name: pkgName, dependencies = [] } of packages) {
    for (const { name: depName, kind } of dependencies) {
      if (!workspaceSet.has(depName)) continue;
      const isNonDev = (kind ?? "normal") !== "dev";
      if (isNonDev) nonDevAdj.get(pkgName).push(depName);
      if (depName === "xtask") record(`${pkgName} -> ${depName}`);
      if (depName === "pamu-runtime-testing" && isNonDev) {
        record(`${pkgName} non-dev ${depName}`);
      }
      if (!isNonDev) {
        if (pkgName === "pamu-provider-api") record(`${pkgName} -> ${depName}`);
        if (
          pkgName === "pamu-adapter-support" &&
          depName !== "pamu-provider-api"
        ) {
          record(`${pkgName} -> ${depName}`);
        }
      }
    }
  }

  for (const pkgName of workspaceSet) {
    const reachable = collectReachable(pkgName, nonDevAdj);
    for (const target of reachable) {
      const badProviderApi = pkgName === "pamu-provider-api";
      const badSupport =
        pkgName === "pamu-adapter-support" && target !== "pamu-provider-api";
      const badRuntime =
        pkgName === "pamu-agent-runtime" &&
        (/^pamu(?:-adapters)?$/.test(target) || isConcreteAdapter(target));
      const badAdapter =
        isConcreteAdapter(pkgName) &&
        isConcreteAdapter(target) &&
        `${pkgName}>${target}` !== "pamu-adapter-antigravity>pamu-adapter-acp";
      if (badProviderApi || badSupport || badRuntime || badAdapter) {
        record(`${pkgName} -> ${target}`);
      }
    }
  }

  const visitState = new Map();
  const detectCycle = (node) => {
    visitState.set(node, 1);
    for (const next of nonDevAdj.get(node) ?? []) {
      if (visitState.get(next) === 1) record(`cycle ${node} -> ${next}`);
      else if (!visitState.has(next)) detectCycle(next);
    }
    visitState.set(node, 2);
  };
  for (const node of workspaceSet) {
    if (!visitState.has(node)) detectCycle(node);
  }
}

// Inspects a child crate Cargo.toml via smol-toml for disallowed parent-traversal path dependencies.
function checkChildCargoToml(relPath, text, violations) {
  const manifest = parseToml(text);
  const depSections = [
    manifest.dependencies,
    manifest["dev-dependencies"],
    manifest["build-dependencies"],
  ];
  if (manifest.target && typeof manifest.target === "object") {
    for (const targetCfg of Object.values(manifest.target)) {
      if (!targetCfg || typeof targetCfg !== "object") continue;
      depSections.push(
        targetCfg.dependencies,
        targetCfg["dev-dependencies"],
        targetCfg["build-dependencies"],
      );
    }
  }
  for (const section of depSections) {
    if (!section || typeof section !== "object") continue;
    for (const [depName, spec] of Object.entries(section)) {
      if (
        spec &&
        typeof spec === "object" &&
        typeof spec.path === "string" &&
        (spec.path === ".." ||
          spec.path.startsWith("../") ||
          spec.path.startsWith("..\\"))
      ) {
        violations.push(
          `${relPath}:1 [path-anchoring] ${depName}.path="${spec.path}"`,
        );
      }
    }
  }
}

// Inspects a tsconfig JSONC file for parent-directory traversal outside package/workspace anchors.
function checkTsconfigAnchoring(relPath, text, violations) {
  const config = parseJsonc(text);
  const options = config.compilerOptions ?? {};
  const extendsList = Array.isArray(config.extends)
    ? config.extends
    : [config.extends];
  const values = [
    ...extendsList,
    options.declarationDir,
    options.tsBuildInfoFile,
    options.outDir,
    ...Object.values(options.paths ?? {}).flat(),
  ];
  for (const value of values) {
    if (typeof value === "string" && /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(value)) {
      violations.push(`${relPath}:1 [path-anchoring] ${value}`);
    }
  }
}

// Scans one text file for Cargo/tsconfig path anchoring and private-string leaks.
function scanTextFile(relPath, text, violations, skipPrivateStrings) {
  if (relPath.endsWith("/Cargo.toml")) {
    checkChildCargoToml(relPath, text, violations);
  }
  if (/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(relPath)) {
    checkTsconfigAnchoring(relPath, text, violations);
  }
  if (skipPrivateStrings) return;
  const checkLocalRefs = relPath !== ".gitignore";
  text.split(/\r?\n/).forEach((line, index) => {
    const location = `${relPath}:${index + 1} [private-strings]`;
    for (const match of line.matchAll(USER_HOME_RE)) {
      if (!ALLOWED_USER_SEGMENTS.test(match[2])) {
        violations.push(`${location} ${match[1]}`);
      }
    }
    for (const match of line.matchAll(DRIVE_PATH_RE)) {
      if (!ALLOWED_DRIVE_SEGMENTS.test(match[2])) {
        violations.push(`${location} ${match[1]}${match[2]}`);
      }
    }
    if (PRIVATE_HOST_RE.test(line)) {
      violations.push(`${location} forbidden host/network literal`);
    }
    if (checkLocalRefs && LOCAL_WORKSPACE_REF_RE.test(line)) {
      violations.push(`${location} forbidden local/reference directory path`);
    }
  });
}

// Runs all repository meta-invariants on tracked files and Cargo metadata.
export function runRepoInvariantsCheck(rootDir, opts = {}) {
  const files =
    opts.files ??
    runCommand("git", ["ls-files", "-z"], rootDir).split("\0").filter(Boolean);
  const violations = [];
  const dirFileCounts = new Map();

  for (const rawPath of files) {
    const relPath = rawPath.replace(/\\/g, "/");
    const absPath = path.join(rootDir, relPath);
    if (!fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) continue;
    const buffer = fs.readFileSync(absPath);
    const isText = !buffer.includes(0);
    const text = isText ? buffer.toString("utf8") : "";
    const baseName = path.posix.basename(relPath);
    const inRustProd = RUST_PROD_PREFIX.test(relPath);
    const inTsProd =
      TS_PROD_PREFIX.test(relPath) && !TS_SKIP_PREFIX.test(relPath);
    const inTsPkgRoot =
      TS_PACKAGE_NON_TEST.test(relPath) && !TS_SKIP_PREFIX.test(relPath);

    if (
      (inTsProd || inTsPkgRoot) &&
      (TS_TEST_FILE.test(baseName) || relPath.includes("/__tests__/"))
    ) {
      violations.push(`${relPath}:1 [test-isolation] TS test in prod`);
    }
    if (
      inRustProd &&
      (/\/(?:__tests__|tests)\//.test(relPath) ||
        RUST_NONSTANDARD_TEST_FILE.test(baseName))
    ) {
      violations.push(
        `${relPath}:1 [test-isolation] Rust test file/dir in src`,
      );
    }
    if (inTsProd && baseName.endsWith(".d.ts") && !ALLOWED_DTS.has(relPath)) {
      violations.push(`${relPath}:1 [no-stray-dts] ${relPath}`);
    }

    const isTrackedProdFile =
      (inRustProd || inTsProd) &&
      PROD_SOURCE_EXT.test(baseName) &&
      !baseName.endsWith(".d.ts");
    if (
      isTrackedProdFile &&
      !TS_TEST_FILE.test(baseName) &&
      !RUST_TEST_EXEMPT.test(relPath)
    ) {
      const dir = path.posix.dirname(relPath);
      dirFileCounts.set(dir, (dirFileCounts.get(dir) ?? 0) + 1);
      const lineCount = text
        ? text.replace(/\r?\n$/, "").split(/\r?\n/).length
        : 0;
      if (
        isText &&
        /\.(?:rs|css)$/.test(baseName) &&
        lineCount > MAX_PROD_LINES
      ) {
        violations.push(
          `${relPath}:1 [file-size] ${lineCount} > ${MAX_PROD_LINES}`,
        );
      }
    }
    if (isText) {
      scanTextFile(relPath, text, violations, Boolean(opts.skipPrivateStrings));
    }
  }

  for (const [dir, count] of dirFileCounts) {
    if (count > MAX_DIR_FILES) {
      violations.push(`${dir}:1 [dir-size] ${count} > ${MAX_DIR_FILES}`);
    }
  }

  if (!opts.skipCargo) {
    const cargoPackages =
      opts.cargoPackages ??
      JSON.parse(
        runCommand(
          "cargo",
          ["metadata", "--no-deps", "--format-version", "1"],
          rootDir,
        ),
      ).packages;
    checkCargoGraph(cargoPackages, violations);
  }

  return {
    violations,
    fileCount: files.length,
    dirCount: dirFileCounts.size,
  };
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const rootDir = path.resolve(path.dirname(selfPath), "..");
  const skipCargo = process.argv.includes("--no-cargo");
  const result = runRepoInvariantsCheck(rootDir, { skipCargo });
  if (result.violations.length > 0) {
    console.error(
      `Invariant check failed:\n  ${result.violations.join("\n  ")}`,
    );
    process.exit(1);
  }
  console.log(
    `Repo invariants ok (${result.fileCount} files, ${result.dirCount} dirs).`,
  );
}
