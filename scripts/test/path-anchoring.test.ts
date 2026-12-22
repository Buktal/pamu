/**
 * Regression invariants for single-source path addressing across Cargo manifests,
 * production Rust modules, TypeScript configs, and Biome `noRestrictedImports` rules.
 * Covers both real repository files and synthetic negative fixtures proving every gate blocks drift.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parse as parseToml } from "smol-toml";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BIOME_BIN = join(
  REPO_ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "biome.exe" : "biome",
);

// Lists tracked repository paths matching `pathspecs` as POSIX-normalized strings.
function gitTrackedFiles(pathspecs: string[]): string[] {
  const out = execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return out
    .split("\0")
    .filter((entry) => entry.length > 0)
    .map((entry) => entry.replace(/\\/g, "/"))
    .sort();
}

// Replaces Rust comments and string literals with spaces while preserving line breaks.
function stripRustCommentsAndStrings(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === "/" && next === "/") {
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          if (source[i] === "\n") out += "\n";
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      out += " ";
      i += 1;
      while (i < source.length && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      if (i < source.length) i += 1;
      continue;
    }
    if (ch === "r" && (next === '"' || next === "#")) {
      let hashes = 0;
      let j = i + 1;
      while (source[j] === "#") {
        hashes += 1;
        j += 1;
      }
      if (source[j] === '"') {
        const closing = `"${"#".repeat(hashes)}`;
        const end = source.indexOf(closing, j + 1);
        const stop = end === -1 ? source.length : end + closing.length;
        for (let k = i; k < stop; k += 1) {
          if (source[k] === "\n") out += "\n";
        }
        out += " ";
        i = stop;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

// Inspects a child Cargo.toml manifest and returns any dependency entries using parent `path = "..*"`.
function findChildCargoParentPaths(tomlText: string): string[] {
  const parsed = parseToml(tomlText) as Record<string, unknown>;
  const violations: string[] = [];

  const scanTable = (sectionName: string, table: unknown) => {
    if (!table || typeof table !== "object" || Array.isArray(table)) return;
    for (const [depName, spec] of Object.entries(
      table as Record<string, unknown>,
    )) {
      if (!spec || typeof spec !== "object" || Array.isArray(spec)) continue;
      const depPath = (spec as Record<string, unknown>).path;
      if (
        typeof depPath === "string" &&
        (depPath === ".." || depPath.startsWith("../"))
      ) {
        violations.push(`${sectionName}.${depName}: path = "${depPath}"`);
      }
    }
  };

  for (const section of [
    "dependencies",
    "dev-dependencies",
    "build-dependencies",
  ]) {
    scanTable(section, parsed[section]);
  }

  const target = parsed.target;
  if (target && typeof target === "object" && !Array.isArray(target)) {
    for (const [cfgKey, cfgBody] of Object.entries(
      target as Record<string, unknown>,
    )) {
      if (!cfgBody || typeof cfgBody !== "object" || Array.isArray(cfgBody)) {
        continue;
      }
      const cfgRecord = cfgBody as Record<string, unknown>;
      for (const section of [
        "dependencies",
        "dev-dependencies",
        "build-dependencies",
      ]) {
        scanTable(`target.${cfgKey}.${section}`, cfgRecord[section]);
      }
    }
  }

  return violations;
}

// Returns 1-based line numbers where production Rust code contains `super::super::`.
function findDisallowedSuperSuper(rustSource: string): number[] {
  const cleaned = stripRustCommentsAndStrings(rustSource);
  const lines = cleaned.split(/\r?\n/);
  const violations: number[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    if (/\bsuper::super::/.test(lines[idx])) {
      violations.push(idx + 1);
    }
  }
  return violations;
}

// Returns whether a tracked Rust file is a production source file (excluding unit and integration tests).
function isProductionRustFile(relPosixPath: string): boolean {
  if (!relPosixPath.endsWith(".rs")) return false;
  if (relPosixPath.endsWith("/tests.rs") || relPosixPath === "tests.rs") {
    return false;
  }
  if (relPosixPath.endsWith("_tests.rs")) return false;
  if (relPosixPath.startsWith("tests/") || relPosixPath.includes("/tests/")) {
    return false;
  }
  return true;
}

// Inspects a tsconfig JSON file and reports any `../` traversal inside extends, cache outputs, outDir, or paths.
function findTsconfigParentTraversal(jsonText: string): string[] {
  const parsed = JSON.parse(jsonText) as {
    extends?: string | string[];
    compilerOptions?: {
      outDir?: unknown;
      declarationDir?: unknown;
      tsBuildInfoFile?: unknown;
      paths?: Record<string, unknown>;
    };
  };
  const violations: string[] = [];

  const checkValue = (field: string, value: unknown) => {
    if (
      typeof value === "string" &&
      (value === ".." || value.includes("../"))
    ) {
      violations.push(`${field}: "${value}"`);
    }
  };

  if (typeof parsed.extends === "string") {
    checkValue("extends", parsed.extends);
  } else if (Array.isArray(parsed.extends)) {
    for (const item of parsed.extends) {
      checkValue("extends[]", item);
    }
  }

  const opts = parsed.compilerOptions;
  if (opts) {
    checkValue("compilerOptions.outDir", opts.outDir);
    checkValue("compilerOptions.declarationDir", opts.declarationDir);
    checkValue("compilerOptions.tsBuildInfoFile", opts.tsBuildInfoFile);
    if (opts.paths && typeof opts.paths === "object") {
      for (const [alias, targets] of Object.entries(opts.paths)) {
        if (Array.isArray(targets)) {
          for (const target of targets) {
            checkValue(`compilerOptions.paths["${alias}"]`, target);
          }
        }
      }
    }
  }

  return violations;
}

// Creates an isolated temp workspace mirroring the repo's real `biome.json` rules for fixture linting.
function createBiomeFixtureWorkspace(): string {
  const dir = mkdtempSync(join(tmpdir(), "pamu-biome-path-anchoring-"));
  const { $schema: _schema, ...restBiome } = JSON.parse(
    readFileSync(join(REPO_ROOT, "biome.json"), "utf8"),
  ) as Record<string, unknown>;
  const fixtureBiome = {
    ...restBiome,
    vcs: { enabled: false },
  };
  writeFileSync(
    join(dir, "biome.json"),
    JSON.stringify(fixtureBiome, null, 2),
    "utf8",
  );
  return dir;
}

// Writes multiple fixtures inside `workspaceDir` and runs a single `biome check` batch invocation.
function runBiomeCheckBatch(
  workspaceDir: string,
  fixtures: Record<string, string>,
) {
  const relPaths = Object.keys(fixtures);
  for (const [relPosixPath, source] of Object.entries(fixtures)) {
    const fullPath = join(workspaceDir, ...relPosixPath.split("/"));
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, source, "utf8");
  }
  const result = spawnSync(BIOME_BIN, ["check", ...relPaths], {
    cwd: workspaceDir,
    encoding: "utf8",
  });
  if (result.error) {
    throw result.error;
  }
  return {
    status: result.status,
    output: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

describe("Single-source path anchoring invariants", () => {
  test("child Cargo.toml manifests contain zero parent relative crate paths and reject synthetic regressions", () => {
    const manifests = gitTrackedFiles(["Cargo.toml", "**/Cargo.toml"]).filter(
      (file) => file !== "Cargo.toml",
    );
    expect(manifests.length).toBeGreaterThanOrEqual(10);

    for (const relPath of manifests) {
      const content = readFileSync(join(REPO_ROOT, relPath), "utf8");
      const violations = findChildCargoParentPaths(content);
      expect(
        violations,
        `Parent relative dependency path in ${relPath}: ${violations.join(", ")}`,
      ).toEqual([]);
    }

    const badToml = [
      "[dependencies]",
      'pamu-provider-api = { path = "../../provider-api" }',
      "serde = { workspace = true }",
      "[dev-dependencies]",
      'pamu-agent-runtime = { path = "../runtime" }',
      "[target.'cfg(windows)'.dependencies]",
      'pamu-adapter-support = { path = "../support" }',
    ].join("\n");
    expect(findChildCargoParentPaths(badToml)).toEqual([
      'dependencies.pamu-provider-api: path = "../../provider-api"',
      'dev-dependencies.pamu-agent-runtime: path = "../runtime"',
      'target.cfg(windows).dependencies.pamu-adapter-support: path = "../support"',
    ]);
  });

  test("production Rust files contain zero super::super:: imports and reject synthetic regressions", () => {
    const prodRustFiles = gitTrackedFiles(["*.rs", "**/*.rs"]).filter(
      isProductionRustFile,
    );
    expect(prodRustFiles.length).toBeGreaterThan(50);

    for (const relPath of prodRustFiles) {
      const content = readFileSync(join(REPO_ROOT, relPath), "utf8");
      const violations = findDisallowedSuperSuper(content);
      expect(
        violations,
        `Disallowed super::super:: in ${relPath} at lines ${violations.join(", ")}`,
      ).toEqual([]);
    }

    const sampleRust = [
      "// super::super::comment_only",
      "/* super::super::block_comment */",
      'const LITERAL: &str = "super::super::in_string";',
      'const RAW: &str = r#"super::super::in_raw_string"#;',
      "use super::sibling::helper;",
      "use super::super::AgentRuntime;",
      "fn f() { let _ = super::super::state::Item; }",
    ].join("\n");
    expect(findDisallowedSuperSuper(sampleRust)).toEqual([6, 7]);
  });

  test("tsconfig files contain zero ../ traversal in extends, cache outputs, or paths and reject synthetic regressions", () => {
    const tsconfigs = gitTrackedFiles(["tsconfig*.json", "**/tsconfig*.json"]);
    expect(tsconfigs.length).toBeGreaterThanOrEqual(7);

    for (const relPath of tsconfigs) {
      const content = readFileSync(join(REPO_ROOT, relPath), "utf8");
      const violations = findTsconfigParentTraversal(content);
      expect(
        violations,
        `Disallowed ../ in ${relPath}: ${violations.join(", ")}`,
      ).toEqual([]);
    }

    const badTsconfig = JSON.stringify({
      extends: "../tsconfig.base.json",
      compilerOptions: {
        outDir: "../../.moon/cache/types/apps/desktop",
        declarationDir: "../.cache/tsc/dts",
        tsBuildInfoFile: "../../node_modules/.cache/tsc/app.tsbuildinfo",
        paths: {
          "@pamu/contracts": ["../../packages/contracts/index.ts"],
        },
      },
      references: [{ path: "../../packages/contracts" }],
    });
    expect(findTsconfigParentTraversal(badTsconfig)).toEqual([
      'extends: "../tsconfig.base.json"',
      'compilerOptions.outDir: "../../.moon/cache/types/apps/desktop"',
      'compilerOptions.declarationDir: "../.cache/tsc/dts"',
      'compilerOptions.tsBuildInfoFile: "../../node_modules/.cache/tsc/app.tsbuildinfo"',
      'compilerOptions.paths["@pamu/contracts"]: "../../packages/contracts/index.ts"',
    ]);
  });

  test("Biome noRestrictedImports blocks parent imports and production #test/* imports in batch while allowing valid anchored imports", () => {
    const workspaceDir = createBiomeFixtureWorkspace();
    try {
      const badBatch = runBiomeCheckBatch(workspaceDir, {
        "apps/desktop/ui/bad-parent.ts":
          'import { foo } from "../foo";\nexport const x = foo;\n',
        "apps/desktop/test/bad-deep-parent.ts":
          'import { bar } from "../../bar";\nexport const y = bar;\n',
        "apps/desktop/ui/bad-test-import.ts":
          'import { installTestTransports } from "#test/support/transportHarness";\nexport const z = installTestTransports;\n',
        "packages/claude-bridge/src/bad-parent.ts":
          'import { state } from "../state";\nexport const b = state;\n',
        "packages/claude-bridge/src/bad-test-import.ts":
          'import { helper } from "#test/helper";\nexport const h = helper;\n',
        "packages/claude-bridge/test/bad-parent.ts":
          'import { helper } from "../src/helper";\nexport const h = helper;\n',
        "scripts/bad-parent.mjs":
          'import { util } from "../util.mjs";\nexport const u = util;\n',
        "scripts/test/bad-parent.ts":
          'import { runRepoInvariantsCheck } from "../check-repo-invariants.mjs";\nexport const r = runRepoInvariantsCheck;\n',
      });
      expect(badBatch.status).not.toBe(0);
      const normalizedOutput = badBatch.output.replace(/\\/g, "/");
      for (const expectedFile of [
        "apps/desktop/ui/bad-parent.ts",
        "apps/desktop/test/bad-deep-parent.ts",
        "apps/desktop/ui/bad-test-import.ts",
        "packages/claude-bridge/src/bad-parent.ts",
        "packages/claude-bridge/src/bad-test-import.ts",
        "packages/claude-bridge/test/bad-parent.ts",
        "scripts/bad-parent.mjs",
        "scripts/test/bad-parent.ts",
      ]) {
        expect(normalizedOutput).toContain(expectedFile);
      }
      expect(normalizedOutput.match(/noRestrictedImports/g)?.length).toBe(8);

      const goodBatch = runBiomeCheckBatch(workspaceDir, {
        "apps/desktop/ui/valid.ts":
          'import { cn } from "@/lib/cn";\nimport { sibling } from "./sibling";\n\nexport const traversalFixture = "src/../../outside/secret.txt";\nexport const ok = [cn, sibling];\n',
        "apps/desktop/test/valid.ts":
          'import { installTestTransports } from "#test/support/transportHarness";\n\nexport const ok = installTestTransports;\n',
        "scripts/test/valid.ts":
          'import { runRepoInvariantsCheck } from "#scripts/check-repo-invariants.mjs";\n\nexport const ok = runRepoInvariantsCheck;\n',
      });
      expect(goodBatch.status).toBe(0);
    } finally {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });
});
