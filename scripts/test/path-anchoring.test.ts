/**
 * Regression invariants for Biome `noRestrictedImports` single-source path anchoring rules.
 * Cargo.toml, tsconfig*.json, and Rust `super::super::` anchoring are enforced directly by
 * `scripts/check-repo-invariants.mjs` and `.config/ast-grep/rules/rust/no-super-super.yml`.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const BIOME_BIN = join(
  REPO_ROOT,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "biome.exe" : "biome",
);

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

describe("Single-source path anchoring invariants (Biome)", () => {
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
