// Thin repository meta-invariant gate (<= 150 lines, zero TS compiler API).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_PROD_LINES = 800;
export const MAX_DIR_FILES = 15;
const ALLOWED_DTS = new Set(["apps/desktop/ui/vite-env.d.ts"]);
const PROD_EXT = /\.(?:ts|tsx|rs|js|mjs|css)$/;
const TS_TEST = /(?:\.(?:test|spec)|^testing)\.(?:ts|tsx|js|mjs)$/;
const RS_PROD =
  /^(?:core\/(?:[^/]+\/){1,2}|apps\/desktop\/src-tauri\/|xtask\/)src\//;
const TS_PROD = /^(?:apps\/desktop\/ui\/|packages\/[^/]+\/src\/|scripts\/)/;
const SKIP_TS =
  /^(?:apps\/desktop\/ui\/components\/ui\/|packages\/contracts\/|scripts\/test\/)/;
const RS_TEST = /(?:^|\/)(?:tests|[^/]+_tests)\.rs$|\/contracts_export/;
const OK_USER =
  /^(?:alice|bob|charlie|dev|demo|user|username|you|yourname|me|test|tester|example|sample|runner|runneradmin|github|ci|admin|owner|pamu|foo|bar|someone|name|work|home|personal|u|<[^>]+>|\$\{?\w+\}?|%\w+%|张三|李四)$/i;
const OK_DRIVE =
  /^(?:repo|repos|work|worktrees|pamuworktrees|oldworktrees|wt|exports|movedrepo|new|project|projects|stranger|users|tmp|temp|example|demo|test|app|src|data|definitely-missing)$/i;
const USER_RE =
  /(?:^|[\s"'`(])((?:[A-Za-z]:[/\\]Users[/\\]|\/(?:Users|home)\/)([^/\\\s"'`,;)>\]}]+))/g;
const DRIVE_RE = /(?:^|[\s"'`(])([D-Yd-y]:[\\/])([^/\\\s"'`,;)>\]}]+)/g;
const PRIV_RE =
  /(?:\b[a-z0-9-]+\.ts\.net\b|\b100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3}\b|(?:hostname\(\)|COMPUTERNAME|process\.env\.HOSTNAME)\s*={2,3}\s*["'])/i;
const isAdp = (n) => /^pamu-adapter-(?!support$)/.test(n);
const sh = (c, a, cwd) => execFileSync(c, a, { cwd, encoding: "utf8" });

// Enforces Cargo workspace dependency layering, dev-only test crates, xtask isolation, and acyclicity.
export function checkCargoGraph(pkgs, out) {
  const ws = new Set(pkgs.map((p) => p.name));
  const adj = new Map(pkgs.map((p) => [p.name, []]));
  const add = (m) => out.push(`Cargo.toml [cargo-graph] ${m}`);
  for (const { name: p, dependencies: deps = [] } of pkgs) {
    for (const { name: d, kind } of deps) {
      if (!ws.has(d)) continue;
      const nonDev = (kind ?? "normal") !== "dev";
      if (nonDev) adj.get(p).push(d);
      const badRt =
        p === "pamu-agent-runtime" &&
        (/^pamu(?:-adapters)?$/.test(d) || isAdp(d));
      const badAdp =
        isAdp(p) &&
        isAdp(d) &&
        `${p}>${d}` !== "pamu-adapter-antigravity>pamu-adapter-acp";
      if (p === "pamu-provider-api" || badRt || badAdp || d === "xtask")
        add(`${p} -> ${d}`);
      if (d === "pamu-runtime-testing" && nonDev) add(`${p} non-dev ${d}`);
    }
  }
  const st = new Map();
  const dfs = (n) => {
    st.set(n, 1);
    for (const nx of adj.get(n) ?? []) {
      if (st.get(nx) === 1) add(`cycle ${n} -> ${nx}`);
      else if (!st.has(nx)) dfs(nx);
    }
    st.set(n, 2);
  };
  for (const n of ws) if (!st.has(n)) dfs(n);
}

// Scans one text file for Cargo/tsconfig path anchoring and private-string leaks.
function scanText(rel, text, out, skipPrivate) {
  if (rel.endsWith("/Cargo.toml") && /\bpath\s*=\s*["']\.\.\//.test(text))
    out.push(`${rel}:1 [path-anchoring] Cargo.toml path="../"`);
  if (/(?:^|\/)tsconfig(?:\.[^/]+)?\.json$/.test(rel)) {
    const c = JSON.parse(text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, ""));
    const o = c.compilerOptions ?? {};
    for (const v of [
      c.extends,
      o.declarationDir,
      o.tsBuildInfoFile,
      o.outDir,
      ...Object.values(o.paths ?? {}).flat(),
    ]) {
      if (typeof v === "string" && v.includes("../../"))
        out.push(`${rel}:1 [path-anchoring] ${v}`);
    }
  }
  if (skipPrivate) return;
  text.split(/\r?\n/).forEach((ln, i) => {
    const at = `${rel}:${i + 1} [private-strings]`;
    for (const m of ln.matchAll(USER_RE))
      if (!OK_USER.test(m[2])) out.push(`${at} ${m[1]}`);
    for (const m of ln.matchAll(DRIVE_RE))
      if (!OK_DRIVE.test(m[2])) out.push(`${at} ${m[1]}${m[2]}`);
    if (PRIV_RE.test(ln)) out.push(`${at} forbidden host/network literal`);
  });
}

// Runs all repository meta-invariants on tracked files and Cargo metadata.
export function runRepoInvariantsCheck(rootDir, opts = {}) {
  const files =
    opts.files ??
    sh("git", ["ls-files", "-z"], rootDir).split("\0").filter(Boolean);
  const metaArgs = ["metadata", "--no-deps", "--format-version", "1"];
  const pkgs =
    opts.cargoPackages ?? JSON.parse(sh("cargo", metaArgs, rootDir)).packages;
  const out = [];
  const dirs = new Map();
  for (const raw of files) {
    const rel = raw.replace(/\\/g, "/");
    const abs = path.join(rootDir, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    const buf = fs.readFileSync(abs);
    const isText = !buf.includes(0);
    const text = isText ? buf.toString("utf8") : "";
    const base = path.posix.basename(rel);
    const rsProd = RS_PROD.test(rel);
    const tsProd = TS_PROD.test(rel) && !SKIP_TS.test(rel);
    if (tsProd && (TS_TEST.test(base) || rel.includes("/__tests__/")))
      out.push(`${rel}:1 [test-isolation] TS test in prod`);
    if (rsProd && /\/(?:__tests__|tests)\//.test(rel))
      out.push(`${rel}:1 [test-isolation] Rust tests dir in src`);
    if (tsProd && base.endsWith(".d.ts") && !ALLOWED_DTS.has(rel))
      out.push(`${rel}:1 [no-stray-dts] ${rel}`);
    const isProd =
      (rsProd || tsProd) && PROD_EXT.test(base) && !base.endsWith(".d.ts");
    if (isProd && !TS_TEST.test(base) && !RS_TEST.test(rel)) {
      const d = path.posix.dirname(rel);
      dirs.set(d, (dirs.get(d) ?? 0) + 1);
      const n = text ? text.replace(/\r?\n$/, "").split(/\r?\n/).length : 0;
      if (isText && /\.(?:rs|css)$/.test(base) && n > MAX_PROD_LINES)
        out.push(`${rel}:1 [file-size] ${n} > ${MAX_PROD_LINES}`);
    }
    if (isText) scanText(rel, text, out, Boolean(opts.skipPrivateStrings));
  }
  for (const [d, c] of dirs)
    if (c > MAX_DIR_FILES)
      out.push(`${d}:1 [dir-size] ${c} > ${MAX_DIR_FILES}`);
  checkCargoGraph(pkgs, out);
  return { violations: out, fileCount: files.length, dirCount: dirs.size };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === self) {
  const root = path.resolve(path.dirname(self), "..");
  const r = runRepoInvariantsCheck(root);
  if (r.violations.length) {
    console.error(`Invariant check failed:\n  ${r.violations.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`Repo invariants ok (${r.fileCount} files, ${r.dirCount} dirs).`);
}
