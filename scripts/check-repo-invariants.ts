// Thin repository meta-invariant gate (zero TypeScript compiler API, <= 350 lines).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

export const MAX_PROD_LINES = 800;
export const MAX_DIR_FILES = 15;

export interface CargoPackage {
  name: string;
  dependencies?: Array<{ name: string; kind?: string | null }>;
}

export interface RepoInvariantsOptions {
  files?: string[];
  cargoPackages?: CargoPackage[];
  skipCargo?: boolean;
  skipPrivateStrings?: boolean;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const ALLOWED_DTS = new Set(["apps/desktop/ui/vite-env.d.ts"]);
const PROD_SOURCE_EXT = /\.(?:ts|tsx|rs|js|mjs|css)$/;
const TS_TEST_FILE = /(?:\.(?:test|spec)|^testing)\.(?:ts|tsx|js|mjs)$/;
const RUST_PROD_PREFIX =
  /^(?:core\/(?:[^/]+\/){1,2}|apps\/desktop\/src-tauri\/|xtask\/)src\//;
const TS_PROD_PREFIX =
  /^(?:apps\/desktop\/ui\/|packages\/[^/]+\/src\/|core\/adapters\/pi\/src\/|scripts\/)/;
const TS_PACKAGE_NON_TEST = /^packages\/[^/]+\/(?!test\/)/;
const TS_SKIP_PREFIX =
  /^(?:apps\/desktop\/ui\/components\/ui\/|packages\/contracts\/|scripts\/test\/)/;
const ALLOWED_USER =
  /^(?:alice|bob|charlie|dev|demo|user|username|you|yourname|me|test|tester|example|sample|runner|runneradmin|github|ci|admin|owner|pamu|foo|bar|someone|name|work|home|personal|u|<[^>]+>|\$\{?\w+\}?|%\w+%|张三|李四)$/i;
const ALLOWED_DRIVE =
  /^(?:repo|repos|work|worktrees|pamuworktrees|oldworktrees|wt|exports|movedrepo|new|project|projects|stranger|users|tmp|temp|example|demo|test|app|src|data|definitely-missing(?:-tool\.exe)?)$/i;
const USER_HOME_RE =
  /(?:^|[\s"'`(]|file:\/\/\/)((?:[A-Za-z]:[/\\]Users[/\\]|\/(?:Users|home)\/)([^/\\\s"'`,;)>\]}]+))/g;
const DRIVE_PATH_RE =
  /(?:^|[\s"'`(]|file:\/\/\/)([D-Zd-z]:[\\/])([^/\\\s"'`,;)>\]}]+)/g;
const PRIVATE_HOST_RE =
  /(?:\b[a-z0-9-]+\.ts\.net\b|\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b|(?:hostname\(\)|COMPUTERNAME|process\.env\.HOSTNAME)\s*={2,3}\s*["'])/i;
const LOCAL_REF_RE =
  /(?<![A-Za-z0-9_])\.(?:local\/(?!share\b|bin\b)|references\/)/;
const isConcreteAdapter = (name: string): boolean =>
  /^pamu-adapter-(?!support$)/.test(name);

const asObj = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const DEP_KINDS = [
  ["dependencies", null],
  ["dev-dependencies", "dev"],
  ["build-dependencies", "build"],
] as const;

// Parses workspace member Cargo.toml manifests via smol-toml without spawning Cargo.
export function loadWorkspaceCargoPackages(rootDir: string): CargoPackage[] {
  const root = asObj(
    parseToml(fs.readFileSync(path.join(rootDir, "Cargo.toml"), "utf8")),
  );
  const members = asObj(root.workspace).members;
  const patterns = Array.isArray(members)
    ? members.filter((m): m is string => typeof m === "string")
    : [];
  const dirs = patterns.flatMap((p) =>
    p.includes("*")
      ? [...new Bun.Glob(p).scanSync({ cwd: rootDir, onlyFiles: false })]
      : [p],
  );
  return dirs.flatMap((member) => {
    const manifestPath = path.join(rootDir, member, "Cargo.toml");
    if (!fs.existsSync(manifestPath)) return [];
    const rec = asObj(parseToml(fs.readFileSync(manifestPath, "utf8")));
    const name = asObj(rec.package).name;
    if (typeof name !== "string") return [];
    const deps: Array<{ name: string; kind: string | null }> = [];
    for (const tbl of [rec, ...Object.values(asObj(rec.target))]) {
      for (const [sec, kind] of DEP_KINDS) {
        for (const [k, s] of Object.entries(asObj(asObj(tbl)[sec]))) {
          const dep = asObj(s).package;
          deps.push({ name: typeof dep === "string" ? dep : k, kind });
        }
      }
    }
    return [{ name, dependencies: deps }];
  });
}

// Enforces transitive Cargo workspace dependency layering, dev-only test crates, and xtask isolation.
export function checkCargoGraph(
  packages: readonly CargoPackage[],
  violations: string[],
): void {
  const ws = new Set(packages.map((pkg) => pkg.name));
  const adj = new Map<string, string[]>(packages.map((pkg) => [pkg.name, []]));
  const rec = (msg: string): void => {
    violations.push(`Cargo.toml [cargo-graph] ${msg}`);
  };
  for (const { name: pkg, dependencies = [] } of packages) {
    for (const { name: dep, kind } of dependencies) {
      if (!ws.has(dep)) continue;
      const nonDev = (kind ?? "normal") !== "dev";
      if (nonDev) adj.get(pkg)?.push(dep);
      if (dep === "xtask") rec(`${pkg} -> ${dep}`);
      if (dep === "pamu-runtime-testing" && nonDev) {
        rec(`${pkg} non-dev ${dep}`);
      }
      const isLeaf = pkg === "pamu-provider-api" || pkg === "pamu-platform";
      const okSup = dep === "pamu-provider-api" || dep === "pamu-platform";
      if (!nonDev && (isLeaf || (pkg === "pamu-adapter-support" && !okSup))) {
        rec(`${pkg} -> ${dep}`);
      }
    }
  }
  for (const pkg of ws) {
    const seen = new Set<string>();
    const stack = [...(adj.get(pkg) ?? [])];
    while (stack.length > 0) {
      const target = stack.pop();
      if (!target || seen.has(target)) continue;
      seen.add(target);
      for (const next of adj.get(target) ?? []) stack.push(next);
      if (target === pkg) rec(`cycle ${pkg} -> ${target}`);
      const bad =
        pkg === "pamu-provider-api" ||
        pkg === "pamu-platform" ||
        (pkg === "pamu-adapter-support" &&
          target !== "pamu-provider-api" &&
          target !== "pamu-platform") ||
        (pkg === "pamu-agent-runtime" &&
          /^pamu(?:-adapters|-adapter-.+)?$/.test(target)) ||
        (isConcreteAdapter(pkg) &&
          isConcreteAdapter(target) &&
          `${pkg}>${target}` !== "pamu-adapter-antigravity>pamu-adapter-acp");
      if (bad) rec(`${pkg} -> ${target}`);
    }
  }
}

// Checks one member Cargo.toml for workspace lints, disabled doctests, and anchored dependency paths.
function checkCargoManifest(
  rootDir: string,
  relPath: string,
  text: string,
  violations: string[],
): void {
  const manifest: unknown = parseToml(text);
  const rec = isRecord(manifest) ? manifest : {};
  if (!isRecord(rec.lints) || rec.lints.workspace !== true)
    violations.push(`${relPath}:1 [cargo-lints] missing workspace lints`);
  const libRs = path.join(rootDir, path.posix.dirname(relPath), "src/lib.rs");
  if (fs.existsSync(libRs) && (!isRecord(rec.lib) || rec.lib.doctest !== false))
    violations.push(`${relPath}:1 [cargo-doctest] missing doctest = false`);
  const targets = isRecord(rec.target) ? Object.values(rec.target) : [];
  for (const tbl of [rec, ...targets]) {
    if (!isRecord(tbl)) continue;
    for (const k of [
      "dependencies",
      "dev-dependencies",
      "build-dependencies",
    ]) {
      const deps = tbl[k];
      if (!isRecord(deps)) continue;
      for (const [dep, spec] of Object.entries(deps)) {
        const p =
          isRecord(spec) && typeof spec.path === "string" ? spec.path : "";
        if (p === ".." || /^\.\.[/\\]/.test(p))
          violations.push(`${relPath}:1 [path-anchoring] ${dep}.path="${p}"`);
      }
    }
  }
}

// Scans one text file for Cargo/tsconfig path anchoring, crate lints/doctest, and private-string leaks.
function scanTextFile(
  rootDir: string,
  relPath: string,
  text: string,
  violations: string[],
  skipPrivateStrings: boolean,
): void {
  if (relPath.endsWith("/Cargo.toml")) {
    checkCargoManifest(rootDir, relPath, text, violations);
  }
  if (/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(relPath)) {
    const cfg: unknown = Bun.JSONC.parse(text);
    const opts =
      isRecord(cfg) && isRecord(cfg.compilerOptions) ? cfg.compilerOptions : {};
    const ext = isRecord(cfg) ? cfg.extends : undefined;
    const paths = isRecord(opts.paths) ? Object.values(opts.paths).flat() : [];
    const vals = [
      ...(Array.isArray(ext) ? ext : [ext]),
      opts.declarationDir,
      opts.tsBuildInfoFile,
      opts.outDir,
      ...paths,
    ];
    for (const v of vals) {
      if (typeof v === "string" && /(?:^|[/\\])\.\.(?:[/\\]|$)/.test(v)) {
        violations.push(`${relPath}:1 [path-anchoring] ${v}`);
      }
    }
  }
  if (skipPrivateStrings) return;
  text.split(/\r?\n/).forEach((line, idx) => {
    const loc = `${relPath}:${idx + 1} [private-strings]`;
    for (const m of line.matchAll(USER_HOME_RE)) {
      if (!ALLOWED_USER.test(m[2] ?? "")) violations.push(`${loc} ${m[1]}`);
    }
    for (const m of line.matchAll(DRIVE_PATH_RE)) {
      if (!ALLOWED_DRIVE.test(m[2] ?? ""))
        violations.push(`${loc} ${m[1]}${m[2]}`);
    }
    if (PRIVATE_HOST_RE.test(line))
      violations.push(`${loc} forbidden host/network literal`);
    if (relPath !== ".gitignore" && LOCAL_REF_RE.test(line)) {
      violations.push(`${loc} forbidden local/reference directory path`);
    }
  });
}

// Checks structural, size, isolation, and text invariants for one workspace file.
function checkSingleFile(
  rootDir: string,
  rawPath: string,
  dirFileCounts: Map<string, number>,
  violations: string[],
  skipPrivateStrings: boolean,
): void {
  const relPath = rawPath.replace(/\\/g, "/");
  const absPath = path.join(rootDir, relPath);
  if (!fs.existsSync(absPath) || fs.statSync(absPath).isDirectory()) return;
  const buffer = fs.readFileSync(absPath);
  const isText = !buffer.includes(0);
  const text = isText ? buffer.toString("utf8") : "";
  const baseName = path.posix.basename(relPath);
  const inRustProd = RUST_PROD_PREFIX.test(relPath);
  const inTsProd =
    TS_PROD_PREFIX.test(relPath) && !TS_SKIP_PREFIX.test(relPath);

  if (relPath.endsWith(".d.ts") && !ALLOWED_DTS.has(relPath)) {
    violations.push(`${relPath}:1 [no-stray-dts] unexpected .d.ts`);
  }
  if (
    inRustProd &&
    (/_tests\.rs$/.test(baseName) || /\/tests\//.test(relPath))
  ) {
    violations.push(`${relPath}:1 [test-isolation] use tests.rs or tests/`);
  }
  if (
    (inTsProd ||
      (TS_PACKAGE_NON_TEST.test(relPath) && !TS_SKIP_PREFIX.test(relPath))) &&
    (TS_TEST_FILE.test(baseName) || /(?:^|\/)__tests__\//.test(relPath))
  ) {
    violations.push(
      `${relPath}:1 [test-isolation] move test file to package test/`,
    );
  }
  if (
    (inRustProd || inTsProd) &&
    PROD_SOURCE_EXT.test(baseName) &&
    baseName !== "tests.rs"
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
    scanTextFile(rootDir, relPath, text, violations, skipPrivateStrings);
  }
}

// Runs meta-invariants on tracked + untracked non-ignored files (`git ls-files`) and Cargo metadata.
export function runRepoInvariantsCheck(
  rootDir: string,
  opts: RepoInvariantsOptions = {},
): { violations: string[]; fileCount: number; dirCount: number } {
  const files =
    opts.files ??
    execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z"], {
      cwd: rootDir,
      encoding: "utf8",
    })
      .split("\0")
      .filter(Boolean);
  const violations: string[] = [];
  const dirFileCounts = new Map<string, number>();

  for (const rawPath of files) {
    checkSingleFile(
      rootDir,
      rawPath,
      dirFileCounts,
      violations,
      Boolean(opts.skipPrivateStrings),
    );
  }
  for (const [dir, count] of dirFileCounts) {
    if (count > MAX_DIR_FILES)
      violations.push(`${dir}:1 [dir-size] ${count} > ${MAX_DIR_FILES}`);
  }
  if (!opts.skipCargo) {
    checkCargoGraph(
      opts.cargoPackages ?? loadWorkspaceCargoPackages(rootDir),
      violations,
    );
  }
  return { violations, fileCount: files.length, dirCount: dirFileCounts.size };
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const rootDir = path.resolve(path.dirname(selfPath), "..");
  const args = process.argv.slice(2);
  const filesIdx = args.indexOf("--files");
  const cliFiles =
    filesIdx >= 0
      ? args.slice(filesIdx + 1).filter((a) => !a.startsWith("--"))
      : undefined;
  const result = runRepoInvariantsCheck(rootDir, {
    skipCargo: args.includes("--no-cargo"),
    ...(cliFiles ? { files: cliFiles } : {}),
  });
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
