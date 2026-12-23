/**
 * Unit and synthetic fixture tests for `scripts/check-repo-invariants.ts` covering all 7
 * repository-level meta-invariants (positive and negative cases) plus self-cap enforcement.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkCargoGraph,
  loadWorkspaceCargoPackages,
  MAX_DIR_FILES,
  MAX_PROD_LINES,
  runRepoInvariantsCheck,
} from "#scripts/check-repo-invariants.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

// Creates a temporary workspace root cleaned up automatically after each test.
function makeTempRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pamu-repo-invariants-"));
  tempDirs.push(dir);
  return dir;
}

// Writes one synthetic fixture file under `rootDir` and returns its POSIX relative path.
function writeFixture(
  rootDir: string,
  relPosix: string,
  content: string | Buffer,
): string {
  const full = path.join(rootDir, relPosix);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return relPosix;
}

// Builds a valid baseline Cargo workspace package list matching Pamu's architecture.
function validCargoPackages() {
  return [
    { name: "pamu-platform", dependencies: [] },
    { name: "pamu-provider-api", dependencies: [] },
    {
      name: "pamu-adapter-support",
      dependencies: [
        { name: "pamu-platform", kind: null },
        { name: "pamu-provider-api", kind: null },
      ],
    },
    {
      name: "pamu-agent-runtime",
      dependencies: [
        { name: "pamu-platform", kind: null },
        { name: "pamu-provider-api", kind: null },
      ],
    },
    {
      name: "pamu-runtime-testing",
      dependencies: [
        { name: "pamu-provider-api", kind: null },
        { name: "pamu-agent-runtime", kind: null },
      ],
    },
    {
      name: "pamu-adapter-acp",
      dependencies: [
        { name: "pamu-provider-api", kind: null },
        { name: "pamu-adapter-support", kind: null },
        { name: "pamu-runtime-testing", kind: "dev" },
      ],
    },
    {
      name: "pamu-adapter-antigravity",
      dependencies: [
        { name: "pamu-provider-api", kind: null },
        { name: "pamu-adapter-support", kind: null },
        { name: "pamu-adapter-acp", kind: null },
        { name: "pamu-runtime-testing", kind: "dev" },
      ],
    },
    {
      name: "pamu-adapter-claude",
      dependencies: [
        { name: "pamu-provider-api", kind: null },
        { name: "pamu-adapter-support", kind: null },
      ],
    },
    {
      name: "pamu-adapters",
      dependencies: [
        { name: "pamu-adapter-acp", kind: null },
        { name: "pamu-adapter-antigravity", kind: null },
        { name: "pamu-adapter-claude", kind: null },
      ],
    },
    {
      name: "pamu",
      dependencies: [
        { name: "pamu-platform", kind: null },
        { name: "pamu-agent-runtime", kind: null },
        { name: "pamu-adapters", kind: null },
      ],
    },
    {
      name: "xtask",
      dependencies: [{ name: "pamu-agent-runtime", kind: null }],
    },
  ];
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("check-repo-invariants.ts", () => {
  test("passes on the real repository and honors self-cap and zero-typescript constraints", () => {
    const scriptPath = path.join(
      REPO_ROOT,
      "scripts",
      "check-repo-invariants.ts",
    );
    const source = fs.readFileSync(scriptPath, "utf8");
    const lineCount = source.replace(/\r?\n$/, "").split(/\r?\n/).length;
    expect(lineCount).toBeLessThanOrEqual(350);
    expect(source).not.toMatch(/from\s+["']typescript["']/);
    expect(source).not.toMatch(/execFileSync\(\s*["']cargo["']/);
    expect(source).not.toContain("cargo metadata");

    const { violations } = runRepoInvariantsCheck(REPO_ROOT);
    expect(violations).toEqual([]);

    const noCargo = runRepoInvariantsCheck(REPO_ROOT, { skipCargo: true });
    expect(noCargo.violations).toEqual([]);
  });

  test("enforces Rust 800-line production cap while delegating CSS/TS line caps to Biome and exempting tests.rs", () => {
    const root = makeTempRoot();
    const okLines = Array.from({ length: MAX_PROD_LINES }, () => "// ok").join(
      "\n",
    );
    const overLines = Array.from(
      { length: MAX_PROD_LINES + 1 },
      () => "// x",
    ).join("\n");

    const files = [
      writeFixture(root, "core/runtime/src/ok.rs", okLines),
      writeFixture(root, "core/runtime/src/too_big.rs", overLines),
      writeFixture(root, "core/runtime/src/tests.rs", overLines),
      writeFixture(root, "apps/desktop/ui/big.css", overLines),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(violations).toHaveLength(1);
    expect(violations.some((v) => v.includes("too_big.rs"))).toBe(true);
    expect(violations.some((v) => v.includes("big.css"))).toBe(false);
  });

  test("enforces 15 flat production files per directory even under partial --files mode", () => {
    const root = makeTempRoot();
    const files: string[] = [];
    for (let i = 1; i <= MAX_DIR_FILES; i += 1) {
      files.push(
        writeFixture(
          root,
          `apps/desktop/ui/features/ok/f${i}.ts`,
          "export {};",
        ),
      );
    }
    for (let i = 1; i <= MAX_DIR_FILES + 1; i += 1) {
      files.push(
        writeFixture(
          root,
          `apps/desktop/ui/features/crowded/f${i}.ts`,
          "export {};",
        ),
      );
      files.push(
        writeFixture(root, `apps/desktop/ui/components/ui/u${i}.tsx`, ""),
      );
    }

    const { violations } = runRepoInvariantsCheck(root, {
      files: ["apps/desktop/ui/features/crowded/f16.ts"],
      cargoPackages: validCargoPackages(),
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toContain("[dir-size]");
    expect(violations[0]).toContain("apps/desktop/ui/features/crowded");
  });

  test("enforces physical test isolation and forbids unregistered .d.ts files in production trees", () => {
    const root = makeTempRoot();
    const files = [
      writeFixture(root, "apps/desktop/ui/vite-env.d.ts", "/// <reference />"),
      writeFixture(root, "apps/desktop/ui/stray.d.ts", "export type X = 1;"),
      writeFixture(root, "apps/desktop/ui/lib/foo.test.ts", "export {};"),
      writeFixture(root, "apps/desktop/ui/lib/__tests__/bar.ts", "export {};"),
      writeFixture(root, "packages/claude-bridge/root.test.ts", "export {};"),
      writeFixture(root, "core/runtime/src/sub/tests/leak.rs", "fn a() {}"),
      writeFixture(root, "core/runtime/src/foo_tests.rs", "fn a() {}"),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(
      violations.some(
        (v) => v.includes("[no-stray-dts]") && v.includes("stray.d.ts"),
      ),
    ).toBe(true);
    expect(violations.some((v) => v.includes("vite-env.d.ts"))).toBe(false);
    expect(
      violations.filter((v) => v.includes("[test-isolation]")),
    ).toHaveLength(5);
  });

  test("enforces transitive workspace Cargo dependency matrix and detects dependency cycles", () => {
    const cleanOut: string[] = [];
    checkCargoGraph(validCargoPackages(), cleanOut);
    expect(cleanOut).toEqual([]);

    const broken = validCargoPackages();
    const pkgByName = (name: string) => {
      const pkg = broken.find((entry) => entry.name === name);
      if (!pkg) throw new Error(`Missing fixture package: ${name}`);
      return pkg;
    };
    // 1. platform and provider-api cannot depend on any workspace crate.
    pkgByName("pamu-platform").dependencies.push({
      name: "pamu-provider-api",
      kind: null,
    });
    pkgByName("pamu-provider-api").dependencies.push({
      name: "pamu-adapter-support",
      kind: null,
    });
    // 2. adapter-support can only depend on provider-api and platform.
    pkgByName("pamu-adapter-support").dependencies.push({
      name: "pamu-agent-runtime",
      kind: null,
    });
    // 3. runtime cannot depend on adapter-support or transitively on a concrete adapter.
    pkgByName("pamu-agent-runtime").dependencies.push({
      name: "pamu-adapter-support",
      kind: null,
    });
    broken.push({
      name: "pamu-helper",
      dependencies: [{ name: "pamu-adapter-claude", kind: null }],
    });
    pkgByName("pamu-agent-runtime").dependencies.push({
      name: "pamu-helper",
      kind: null,
    });
    // 4. sibling adapters cannot depend on each other (except antigravity -> acp),
    // and adapters / registry cannot non-dev depend on pamu-agent-runtime or pamu.
    pkgByName("pamu-adapter-claude").dependencies.push({
      name: "pamu-adapter-acp",
      kind: null,
    });
    pkgByName("pamu-adapter-claude").dependencies.push({
      name: "pamu-agent-runtime",
      kind: null,
    });
    pkgByName("pamu-adapters").dependencies.push({
      name: "pamu-agent-runtime",
      kind: null,
    });
    // 5. pamu-runtime-testing is dev-only.
    pkgByName("pamu").dependencies.push({
      name: "pamu-runtime-testing",
      kind: null,
    });
    // 6. xtask cannot be depended on by any crate.
    pkgByName("pamu").dependencies.push({ name: "xtask", kind: null });

    const out: string[] = [];
    checkCargoGraph(broken, out);
    expect(
      out.some((v) => v.includes("pamu-platform -> pamu-provider-api")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-provider-api -> pamu-adapter-support")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-adapter-support -> pamu-agent-runtime")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-agent-runtime -> pamu-adapter-support")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-agent-runtime -> pamu-adapter-claude")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-adapter-claude -> pamu-adapter-acp")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-adapter-claude -> pamu-agent-runtime")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-adapters -> pamu-agent-runtime")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu non-dev pamu-runtime-testing")),
    ).toBe(true);
    expect(out.some((v) => v.includes("pamu -> xtask"))).toBe(true);
    expect(out.some((v) => v.includes("cycle"))).toBe(true);
  });

  test("gitleaks enforces secrets and private-string guardrails via .gitleaks.toml", () => {
    const root = makeTempRoot();
    const badUserWin = ["C:", "Users", "RealPerson", "secret"].join("\\");
    const badDrive = ["E:", "MyPrivateVault", "keys"].join("\\");
    const badLocalDir = `see .${"local"}/plans/secret.md`;
    const badTailscale = `https://${["workstation", "tail1234", "ts", "net"].join(".")}/api`;
    const badCgnat = `proxy = ${["100", "64", "12", "34"].join(".")}:8080`;
    writeFixture(
      root,
      "docs/safe.md",
      [
        "C:\\Users\\Alice\\project",
        "/Users/dev/repo",
        "/home/runneradmin/work",
        "D:/repo/example",
        "~/.local/bin/claude",
        "~/.local/share/win.buktal.pamu",
      ].join("\n"),
    );
    writeFixture(root, ".gitignore", `/.${"local"}/\n`);

    const configPath = path.join(REPO_ROOT, ".gitleaks.toml");
    const gitleaksBin = new TextDecoder()
      .decode(
        Bun.spawnSync(["mise", "which", "gitleaks"], {
          cwd: REPO_ROOT,
          stdout: "pipe",
          stderr: "pipe",
        }).stdout,
      )
      .trim();
    const cleanProc = Bun.spawnSync(
      [
        gitleaksBin,
        "dir",
        "--no-banner",
        "--no-color",
        "--config",
        configPath,
        ".",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(cleanProc.exitCode).toBe(0);

    writeFixture(
      root,
      "docs/leaks.md",
      [badUserWin, badDrive, badLocalDir, badTailscale, badCgnat].join("\n"),
    );
    const reportPath = path.join(root, "report.json");
    const leakProc = Bun.spawnSync(
      [
        gitleaksBin,
        "dir",
        "--no-banner",
        "--no-color",
        "--config",
        configPath,
        "--report-format",
        "json",
        "--report-path",
        reportPath,
        ".",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    expect(leakProc.exitCode).toBe(1);
    const findings = JSON.parse(fs.readFileSync(reportPath, "utf8")) as Array<{
      RuleID: string;
    }>;
    const ruleIds = new Set(findings.map((f) => f.RuleID));
    expect(ruleIds.has("pamu-private-user-home-path")).toBe(true);
    expect(ruleIds.has("pamu-private-drive-path")).toBe(true);
    expect(ruleIds.has("pamu-local-reference-path")).toBe(true);
    expect(ruleIds.has("pamu-private-host-or-cgnat")).toBe(true);
  });

  test("enforces Cargo.toml and tsconfig single-source path anchoring", () => {
    const root = makeTempRoot();
    const configDirVar = `\${configDir}`;
    const files = [
      writeFixture(
        root,
        "core/adapters/bad/Cargo.toml",
        [
          "[lints]",
          "workspace = true",
          "[dependencies]",
          'pamu-provider-api = { path = ".." }',
          '[target."cfg(windows)".dependencies]',
          'pamu-adapter-support = { path = "../support" }',
          "",
        ].join("\n"),
      ),
      writeFixture(
        root,
        "apps/desktop/tsconfig.json",
        [
          "// Leading comment",
          "{",
          '  "extends": ["../tsconfig/base.json"],',
          '  "compilerOptions": {',
          `    "declarationDir": "${configDirVar}/.cache/tsc/dts",`,
          '    "paths": { "@/*": ["./ui/*", "../escape/*"] }',
          "  }",
          "}",
        ].join("\n"),
      ),
      writeFixture(
        root,
        "packages/claude-bridge/tsconfig.json",
        [
          "/* Safe block comment with https://example.com */",
          "{",
          '  "extends": "@pamu/tsconfig/base.json",',
          '  "compilerOptions": {',
          `    "declarationDir": "${configDirVar}/.cache/tsc/dts",`,
          '    "paths": { "@/*": ["./src/*"] }',
          "  }",
          "}",
        ].join("\n"),
      ),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(
      violations.filter((v) => v.includes("[path-anchoring]")),
    ).toHaveLength(4);
    expect(
      violations.filter((v) => v.includes("core/adapters/bad/Cargo.toml")),
    ).toHaveLength(2);
    expect(
      violations.filter((v) => v.includes("apps/desktop/tsconfig.json")),
    ).toHaveLength(2);
  });

  test("enforces Cargo [lints] workspace = true, [lib] doctest = false, and pi extension TS_PROD_PREFIX", () => {
    const root = makeTempRoot();
    const files = [
      writeFixture(
        root,
        "core/sample/Cargo.toml",
        ['[package]\nname = "sample"\n'].join("\n"),
      ),
      writeFixture(root, "core/sample/src/lib.rs", "pub fn ok() {}\n"),
      writeFixture(
        root,
        "core/good/Cargo.toml",
        "[lib]\ndoctest = false\n[lints]\nworkspace = true\n",
      ),
      writeFixture(root, "core/good/src/lib.rs", "pub fn ok() {}\n"),
      writeFixture(
        root,
        "core/adapters/pi/src/extension.test.ts",
        "export {};\n",
      ),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(
      violations.some(
        (v) =>
          v.includes("core/sample/Cargo.toml") && v.includes("[cargo-lints]"),
      ),
    ).toBe(true);
    expect(
      violations.some(
        (v) =>
          v.includes("core/sample/Cargo.toml") && v.includes("[cargo-doctest]"),
      ),
    ).toBe(true);
    expect(violations.some((v) => v.includes("core/good/Cargo.toml"))).toBe(
      false,
    );
    expect(
      violations.some(
        (v) =>
          v.includes("core/adapters/pi/src/extension.test.ts") &&
          v.includes("[test-isolation]"),
      ),
    ).toBe(true);
  });

  test("loadWorkspaceCargoPackages parses workspace members, renamed deps, and target dev-dependencies without cargo", () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "Cargo.toml",
      '[workspace]\nmembers = ["core/platform", "core/provider-api", "core/app"]\n',
    );
    writeFixture(
      root,
      "core/platform/Cargo.toml",
      '[package]\nname = "pamu-platform"\n[target.\'cfg(windows)\'.dev-dependencies]\nrenamed_api = { package = "pamu-provider-api", workspace = true }\n',
    );
    writeFixture(
      root,
      "core/provider-api/Cargo.toml",
      '[package]\nname = "pamu-provider-api"\n',
    );
    writeFixture(
      root,
      "core/app/Cargo.toml",
      '[package]\nname = "pamu"\n[dependencies]\nplat = { package = "pamu-platform", workspace = true }\n',
    );
    const pkgs = loadWorkspaceCargoPackages(root);
    expect(pkgs.map((p) => p.name).sort()).toEqual([
      "pamu",
      "pamu-platform",
      "pamu-provider-api",
    ]);
    const violations: string[] = [];
    checkCargoGraph(pkgs, violations);
    expect(
      violations.some((v) => v.includes("pamu-platform -> pamu-provider-api")),
    ).toBe(true);
  });

  test("supports --no-cargo --files CLI mode for staged pre-commit checks", () => {
    const proc = Bun.spawnSync(
      [
        "bun",
        "scripts/check-repo-invariants.ts",
        "--no-cargo",
        "--files",
        "README.md",
        "package.json",
      ],
      { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    expect(new TextDecoder().decode(proc.stdout)).toContain(
      "Repo invariants ok (2 files,",
    );
  });
});
