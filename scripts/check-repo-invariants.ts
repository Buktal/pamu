// Thin repository meta-invariant gate (zero TypeScript compiler API).
// Secrets and private-string scanning are delegated to `gitleaks` (`.gitleaks.toml`);
// JS/TS/CSS file-line limits and static UI layering are delegated to Biome (`biome.json`).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_PROD_LINES = 800;
export const MAX_DIR_FILES = 15;

export interface CargoPackage {
  name: string;
  dependencies?: Array<{ name: string; kind?: string | null }>;
}

export interface RepoInvariantsOptions {
  files?: string[];
  cargoPackages?: CargoPackage[];
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const ALLOWED_DTS = new Set(["apps/desktop/ui/vite-env.d.ts"]);
const PROD_SOURCE_EXT = /\.(?:ts|tsx|rs|js|mjs|css)$/;
const TS_TEST_FILE = /(?:\.(?:test|spec)|^testing)\.(?:ts|tsx|js|mjs)$/;
const FEATURE_FILE_RE =
  /^apps\/desktop\/ui\/features\/([^/]+)\/.*\.(?:ts|tsx)$/;
const FEATURE_IMPORT_RE =
  /(?:\bfrom\s+|\bimport\s+|\bimport\s*\(\s*)["']@\/features\/([^/'"?#]+)/g;
const RUST_PROD_PREFIX =
  /^(?:core\/(?:[^/]+\/){1,2}|apps\/desktop\/src-tauri\/|xtask\/)src\//;
const TS_PROD_PREFIX =
  /^(?:apps\/desktop\/ui\/|packages\/[^/]+\/src\/|core\/adapters\/pi\/src\/|scripts\/)/;
const TS_PACKAGE_NON_TEST = /^packages\/[^/]+\/(?!test\/)/;
const TS_SKIP_PREFIX =
  /^(?:apps\/desktop\/ui\/components\/ui\/|packages\/contracts\/|scripts\/test\/)/;
const isConcreteAdapter = (name: string): boolean =>
  /^pamu-adapter-(?!support$)/.test(name);

const asObj = (v: unknown): Record<string, unknown> => (isRecord(v) ? v : {});
const DEP_KINDS = [
  ["dependencies", null],
  ["dev-dependencies", "dev"],
  ["build-dependencies", "build"],
] as const;

// Parses workspace member Cargo.toml manifests via Bun.TOML.parse without spawning Cargo.
export function loadWorkspaceCargoPackages(rootDir: string): CargoPackage[] {
  const root = asObj(
    Bun.TOML.parse(fs.readFileSync(path.join(rootDir, "Cargo.toml"), "utf8")),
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
    const rec = asObj(Bun.TOML.parse(fs.readFileSync(manifestPath, "utf8")));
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
      const isAdapterSide = isConcreteAdapter(pkg) || pkg === "pamu-adapters";
      const bad =
        pkg === "pamu-provider-api" ||
        pkg === "pamu-platform" ||
        (pkg === "pamu-adapter-support" &&
          target !== "pamu-provider-api" &&
          target !== "pamu-platform") ||
        (pkg === "pamu-agent-runtime" &&
          /^pamu(?:-adapters|-adapter-.+)?$/.test(target)) ||
        (isAdapterSide &&
          (target === "pamu-agent-runtime" || target === "pamu")) ||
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
  const rec = asObj(Bun.TOML.parse(text));
  const lints = asObj(rec.lints);
  const c = asObj(lints.clippy);
  const okPlatform =
    relPath === "core/platform/Cargo.toml" &&
    asObj(lints.rust).unsafe_code === "deny" &&
    c.too_many_lines === "deny" &&
    c.allow_attributes === "deny" &&
    c.allow_attributes_without_reason === "deny";
  if (!okPlatform && lints.workspace !== true)
    violations.push(`${relPath}:1 [cargo-lints] missing workspace lints`);
  const libRs = path.join(rootDir, path.posix.dirname(relPath), "src/lib.rs");
  if (fs.existsSync(libRs) && asObj(rec.lib).doctest !== false)
    violations.push(`${relPath}:1 [cargo-doctest] missing doctest = false`);
  for (const tbl of [rec, ...Object.values(asObj(rec.target))]) {
    for (const [k] of DEP_KINDS) {
      for (const [dep, spec] of Object.entries(asObj(asObj(tbl)[k]))) {
        const p =
          isRecord(spec) && typeof spec.path === "string" ? spec.path : "";
        if (p === ".." || /^\.\.[/\\]/.test(p))
          violations.push(`${relPath}:1 [path-anchoring] ${dep}.path="${p}"`);
      }
    }
  }
}

// Strips JS/TS comments and string contents while keeping quoted module specifiers intact
// so import/export regex scans never match commented-out code or string literal prose.
function maskCommentsAndProseStrings(text: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
        if (text[i] === "\n") out.push("\n");
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      const before = out.join("").slice(-32);
      const isSpecifier =
        quote !== "`" && /(?:\bfrom|\bimport|\bimport\s*\()\s*$/.test(before);
      const start = i;
      i += 1;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === "\\") i += 1;
        i += 1;
      }
      if (i < text.length) i += 1;
      out.push(isSpecifier ? text.slice(start, i) : `${quote}${quote}`);
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

// Enforces dynamic sibling feature-domain isolation inside apps/desktop/ui/features/.
function checkFeatureDomainIsolation(
  relPath: string,
  text: string,
  violations: string[],
): void {
  const fileMatch = FEATURE_FILE_RE.exec(relPath);
  if (!fileMatch) return;
  const domain = fileMatch[1];
  if (!domain || domain === "shell") return;
  const masked = maskCommentsAndProseStrings(text);
  for (const match of masked.matchAll(FEATURE_IMPORT_RE)) {
    const target = match[1];
    if (target && target !== domain) {
      violations.push(
        `${relPath}:1 [feature-isolation] ${domain} -> ${target}`,
      );
    }
  }
}

// Scans one text file for Cargo/tsconfig path anchoring, crate lints/doctest, and feature isolation.
function scanTextFile(
  rootDir: string,
  relPath: string,
  text: string,
  violations: string[],
): void {
  checkFeatureDomainIsolation(relPath, text, violations);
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
}

// Returns true when `relPath` counts toward the per-directory production file cap.
function isCountedProdFile(relPath: string): boolean {
  const baseName = path.posix.basename(relPath);
  if (baseName === "tests.rs" || !PROD_SOURCE_EXT.test(baseName)) return false;
  return (
    RUST_PROD_PREFIX.test(relPath) ||
    (TS_PROD_PREFIX.test(relPath) && !TS_SKIP_PREFIX.test(relPath))
  );
}

// Counts real sibling production files in one touched directory (for partial `--files` runs).
function countDirProdFiles(rootDir: string, dirPosix: string): number {
  const absDir = path.join(rootDir, dirPosix);
  if (!fs.existsSync(absDir)) return 0;
  let count = 0;
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const rel = dirPosix === "." ? entry.name : `${dirPosix}/${entry.name}`;
    if (isCountedProdFile(rel)) count += 1;
  }
  return count;
}

// Checks structural, size, isolation, and text invariants for one workspace file.
function checkSingleFile(
  rootDir: string,
  rawPath: string,
  dirFileCounts: Map<string, number>,
  touchedProdDirs: Set<string>,
  violations: string[],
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

  if (/^scripts\/.*\.mjs$/.test(relPath)) {
    violations.push(`${relPath}:1 [no-script-mjs] forbidden .mjs script`);
  }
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
  if (isCountedProdFile(relPath)) {
    const dir = path.posix.dirname(relPath);
    dirFileCounts.set(dir, (dirFileCounts.get(dir) ?? 0) + 1);
    touchedProdDirs.add(dir);
    const lineCount = text
      ? text.replace(/\r?\n$/, "").split(/\r?\n/).length
      : 0;
    if (isText && baseName.endsWith(".rs") && lineCount > MAX_PROD_LINES) {
      violations.push(
        `${relPath}:1 [file-size] ${lineCount} > ${MAX_PROD_LINES}`,
      );
    }
  }
  if (isText) {
    scanTextFile(rootDir, relPath, text, violations);
  }
}

// Runs meta-invariants on tracked + untracked non-ignored files (`git ls-files`) and Cargo manifests.
export function runRepoInvariantsCheck(
  rootDir: string,
  opts: RepoInvariantsOptions = {},
): { violations: string[]; fileCount: number; dirCount: number } {
  const isPartialFiles = opts.files !== undefined;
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
  const touchedProdDirs = new Set<string>();

  for (const rawPath of files) {
    checkSingleFile(
      rootDir,
      rawPath,
      dirFileCounts,
      touchedProdDirs,
      violations,
    );
  }
  if (isPartialFiles) {
    for (const dir of touchedProdDirs) {
      dirFileCounts.set(dir, countDirProdFiles(rootDir, dir));
    }
  }
  for (const [dir, count] of dirFileCounts) {
    if (count > MAX_DIR_FILES)
      violations.push(`${dir}:1 [dir-size] ${count} > ${MAX_DIR_FILES}`);
  }
  checkCargoGraph(
    opts.cargoPackages ?? loadWorkspaceCargoPackages(rootDir),
    violations,
  );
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
