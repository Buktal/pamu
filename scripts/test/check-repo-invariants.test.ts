/**
 * Unit and synthetic fixture tests for `scripts/check-repo-invariants.mjs` covering all 7
 * repository-level meta-invariants (positive and negative cases) plus self-cap enforcement.
 */
import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  checkCargoGraph,
  MAX_DIR_FILES,
  MAX_PROD_LINES,
  runRepoInvariantsCheck,
} from "#scripts/check-repo-invariants.mjs";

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
    { name: "pamu-provider-api", dependencies: [] },
    {
      name: "pamu-adapter-support",
      dependencies: [{ name: "pamu-provider-api", kind: null }],
    },
    {
      name: "pamu-agent-runtime",
      dependencies: [
        { name: "pamu-provider-api", kind: null },
        { name: "pamu-adapter-support", kind: null },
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

describe("check-repo-invariants.mjs", () => {
  test("passes on the real repository and honors its own <= 150-line and zero-typescript constraints", () => {
    const scriptPath = path.join(
      REPO_ROOT,
      "scripts",
      "check-repo-invariants.mjs",
    );
    const source = fs.readFileSync(scriptPath, "utf8");
    const lineCount = source.replace(/\r?\n$/, "").split(/\r?\n/).length;
    expect(lineCount).toBeLessThanOrEqual(150);
    expect(source).not.toMatch(/from\s+["']typescript["']/);

    const { violations } = runRepoInvariantsCheck(REPO_ROOT);
    expect(violations).toEqual([]);
  });

  test("enforces Rust and CSS 800-line production cap while exempting tests.rs and contracts_export", () => {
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
      writeFixture(root, "core/runtime/src/contracts_export/mod.rs", overLines),
      writeFixture(root, "apps/desktop/ui/big.css", overLines),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(violations).toHaveLength(2);
    expect(violations.some((v) => v.includes("too_big.rs"))).toBe(true);
    expect(violations.some((v) => v.includes("big.css"))).toBe(true);
  });

  test("enforces 15 flat production files per directory while ignoring generated and test directories", () => {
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
      files,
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
      writeFixture(root, "core/runtime/src/sub/tests/leak.rs", "fn a() {}"),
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
    ).toHaveLength(3);
  });

  test("enforces workspace Cargo dependency matrix and detects dependency cycles", () => {
    const cleanOut: string[] = [];
    checkCargoGraph(validCargoPackages(), cleanOut);
    expect(cleanOut).toEqual([]);

    const broken = validCargoPackages();
    // 1. provider-api cannot depend on any workspace crate.
    broken[0]?.dependencies.push({ name: "pamu-adapter-support", kind: null });
    // 2. runtime cannot reverse-depend on host or adapters.
    broken[2]?.dependencies.push({ name: "pamu-adapter-claude", kind: null });
    // 3. sibling adapters cannot depend on each other (except antigravity -> acp).
    broken[6]?.dependencies.push({ name: "pamu-adapter-acp", kind: null });
    // 4. pamu-runtime-testing is dev-only.
    broken[8]?.dependencies.push({ name: "pamu-runtime-testing", kind: null });
    // 5. xtask cannot be depended on by any crate.
    broken[8]?.dependencies.push({ name: "xtask", kind: null });
    // 6. cycle between two crates.
    broken[1]?.dependencies.push({ name: "pamu-agent-runtime", kind: null });

    const out: string[] = [];
    checkCargoGraph(broken, out);
    expect(
      out.some((v) => v.includes("pamu-provider-api -> pamu-adapter-support")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-agent-runtime -> pamu-adapter-claude")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu-adapter-claude -> pamu-adapter-acp")),
    ).toBe(true);
    expect(
      out.some((v) => v.includes("pamu non-dev pamu-runtime-testing")),
    ).toBe(true);
    expect(out.some((v) => v.includes("pamu -> xtask"))).toBe(true);
    expect(out.some((v) => v.includes("cycle"))).toBe(true);
  });

  test("scans tracked text files for private strings while allowing neutral placeholders and binary files", () => {
    const root = makeTempRoot();
    const badUserWin = ["C:", "Users", "RealPerson", "secret"].join("\\");
    const badUserMac = ["", "Users", "johndoe", "work"].join("/");
    const badDrive = ["E:", "MyPrivateVault", "keys"].join("\\");
    const badTailscale = `https://${["workstation", "tail1234", "ts", "net"].join(".")}/api`;
    const badCgnat = `proxy = ${["100", "64", "12", "34"].join(".")}:8080`;
    const badHost = `if (os.${"hostname()"} === "my-personal-laptop") {}`;
    const files = [
      writeFixture(
        root,
        "docs/safe.md",
        [
          "C:\\Users\\Alice\\project",
          "/Users/dev/repo",
          "/home/runneradmin/work",
          "D:/repo/example",
          "Z:\\definitely-missing\\tool.exe",
        ].join("\n"),
      ),
      writeFixture(
        root,
        "docs/leaks.md",
        [
          badUserWin,
          badUserMac,
          badDrive,
          badTailscale,
          badCgnat,
          badHost,
        ].join("\n"),
      ),
      writeFixture(
        root,
        "assets/logo.bin",
        Buffer.from([0x00, 0x01, ...Buffer.from(badUserWin)]),
      ),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(violations.some((v) => v.includes("docs/safe.md"))).toBe(false);
    expect(violations.some((v) => v.includes("assets/logo.bin"))).toBe(false);
    expect(
      violations.filter((v) => v.includes("[private-strings]")),
    ).toHaveLength(6);
  });

  test("enforces Cargo.toml and tsconfig single-source path anchoring", () => {
    const root = makeTempRoot();
    const configDirVar = `\${configDir}`;
    const files = [
      writeFixture(
        root,
        "core/adapters/bad/Cargo.toml",
        '[dependencies]\npamu-provider-api = { path = "../../provider-api" }\n',
      ),
      writeFixture(
        root,
        "apps/desktop/tsconfig.json",
        JSON.stringify({
          extends: "../../packages/tsconfig/base.json",
          compilerOptions: {
            declarationDir: `${configDirVar}/.cache/tsc/dts`,
          },
        }),
      ),
      writeFixture(
        root,
        "packages/claude-bridge/tsconfig.json",
        JSON.stringify({
          extends: "@pamu/tsconfig/base.json",
          compilerOptions: {
            declarationDir: `${configDirVar}/.cache/tsc/dts`,
          },
        }),
      ),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(
      violations.filter((v) => v.includes("[path-anchoring]")),
    ).toHaveLength(2);
    expect(
      violations.some((v) => v.includes("core/adapters/bad/Cargo.toml")),
    ).toBe(true);
    expect(
      violations.some((v) => v.includes("apps/desktop/tsconfig.json")),
    ).toBe(true);
  });
});
