/**
 * Unit and synthetic fixture tests for `scripts/check-repo-invariants.ts` and Biome 2.6
 * UI layering/enum overrides (positive and negative cases).
 */
import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  checkCargoGraph,
  loadWorkspaceCargoPackages,
  MAX_DIR_FILES,
  MAX_PROD_LINES,
  runRepoInvariantsCheck,
} from "#scripts/check-repo-invariants.ts";
import { REPO_ROOT, useTempDirFactory, writeFixture } from "./support";

const makeTempRoot = useTempDirFactory("pamu-repo-invariants-");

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

describe("check-repo-invariants.ts", () => {
  test("passes on the real repository", () => {
    const { violations } = runRepoInvariantsCheck(REPO_ROOT);
    expect(violations).toEqual([]);
  }, 15_000);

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

  test("enforces transitive workspace Cargo dependency matrix", () => {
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
  });

  test("forbids sibling feature-domain imports and scripts/*.mjs while allowing features/shell", () => {
    const root = makeTempRoot();
    const files = [
      writeFixture(
        root,
        "apps/desktop/ui/features/settings/bad.ts",
        [
          'import { x } from "@/features/threads/state";',
          'export { y } from "@/features/usage";',
          'import "@/features/providers/init";',
          'const load = () => import("@/features/terminal");',
          'import { own } from "@/features/settings/local";',
          "const prose = 'import { fake } from \"@/features/workspace\";';",
          'import type { T } from "@/features/git";',
          '// import { ignored } from "@/features/workspace";',
        ].join("\n"),
      ),
      writeFixture(
        root,
        "apps/desktop/ui/features/shell/assemble.ts",
        [
          'import { a } from "@/features/settings";',
          'import { b } from "@/features/threads";',
        ].join("\n"),
      ),
      writeFixture(root, "scripts/legacy.mjs", "export const ok = true;\n"),
    ];

    const { violations } = runRepoInvariantsCheck(root, {
      files,
      cargoPackages: validCargoPackages(),
    });
    expect(
      violations.filter((v) => v.includes("[feature-isolation]")),
    ).toHaveLength(5);
    expect(
      violations.some((v) => v.includes("features/shell/assemble.ts")),
    ).toBe(false);
    expect(
      violations.some(
        (v) =>
          v.includes("scripts/legacy.mjs") && v.includes("[no-script-mjs]"),
      ),
    ).toBe(true);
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

  test("always enforces Cargo dependency graph even in --files partial pre-commit mode", () => {
    const root = makeTempRoot();
    writeFixture(
      root,
      "Cargo.toml",
      '[workspace]\nmembers = ["core/platform", "core/provider-api"]\n',
    );
    writeFixture(
      root,
      "core/platform/Cargo.toml",
      '[package]\nname = "pamu-platform"\n[dependencies]\npamu-provider-api = { workspace = true }\n',
    );
    writeFixture(
      root,
      "core/provider-api/Cargo.toml",
      '[package]\nname = "pamu-provider-api"\n',
    );
    const readme = writeFixture(root, "README.md", "# hi\n");

    const { violations } = runRepoInvariantsCheck(root, { files: [readme] });
    expect(
      violations.some((v) => v.includes("pamu-platform -> pamu-provider-api")),
    ).toBe(true);

    const proc = Bun.spawnSync(
      [
        "bun",
        "scripts/check-repo-invariants.ts",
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

  test("biome.json enforces UI layering, @tauri-apps/api bridge restriction, and UI index noEnum", () => {
    const biomeBin = path.join(REPO_ROOT, "node_modules", ".bin", "biome");
    const root = makeTempRoot();
    const parsedCfg: unknown = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "biome.json"), "utf8"),
    );
    if (
      typeof parsedCfg !== "object" ||
      parsedCfg === null ||
      Array.isArray(parsedCfg)
    ) {
      throw new Error("Expected biome.json to parse as an object");
    }
    const cfg: Record<string, unknown> = Object.fromEntries(
      Object.entries(parsedCfg),
    );
    delete cfg.$schema;
    cfg.vcs = { enabled: false };
    writeFixture(root, "biome.json", JSON.stringify(cfg));
    const lintFixture = (relPath: string, code: string) => {
      writeFixture(root, relPath, code);
      const proc = Bun.spawnSync(
        [
          biomeBin,
          "lint",
          "--only=style/noRestrictedImports",
          "--only=style/noEnum",
          "--error-on-warnings",
          path.join(root, relPath),
        ],
        { cwd: root, stdout: "pipe", stderr: "pipe" },
      );
      return {
        exitCode: proc.exitCode,
        stderr: new TextDecoder().decode(proc.stderr),
      };
    };

    const libImport = lintFixture(
      "apps/desktop/ui/lib/bad.ts",
      'import { x } from "@/features/threads";\nexport { x };\n',
    );
    expect(libImport.exitCode).not.toBe(0);
    expect(libImport.stderr).toContain("lint/style/noRestrictedImports");

    const featureTauri = lintFixture(
      "apps/desktop/ui/features/threads/bad.ts",
      'import { invoke } from "@tauri-apps/api/core";\nexport { invoke };\n',
    );
    expect(featureTauri.exitCode).not.toBe(0);
    expect(featureTauri.stderr).toContain("lint/style/noRestrictedImports");

    const unknownDirTauri = lintFixture(
      "apps/desktop/ui/experimental/bad.ts",
      'import { invoke } from "@tauri-apps/api/core";\nexport { invoke };\n',
    );
    expect(unknownDirTauri.exitCode).not.toBe(0);
    expect(unknownDirTauri.stderr).toContain("lint/style/noRestrictedImports");

    const bridgeTauri = lintFixture(
      "apps/desktop/ui/agent/bridge.ts",
      'import { invoke } from "@tauri-apps/api/core";\nexport { invoke };\n',
    );
    expect(bridgeTauri.exitCode).toBe(0);

    const indexEnum = lintFixture(
      "apps/desktop/ui/features/shell/index.ts",
      'export enum Mode {\n  Ready = "ready",\n}\n',
    );
    expect(indexEnum.exitCode).not.toBe(0);
    expect(indexEnum.stderr).toContain("lint/style/noEnum");

    // Feature modules and non-wrapper shared components cannot bypass Pamu wrappers
    // to import wrapped @/components/ui/* primitives or overlay surfaces/items,
    // while retaining ../, #test/*, and @tauri-apps/api/* bans.
    for (const primitive of [
      "alert",
      "alert-dialog",
      "badge",
      "button",
      "checkbox",
      "collapsible",
      "empty",
      "field",
      "input-group",
      "kbd",
      "label",
      "select",
      "switch",
      "textarea",
      "toggle",
      "toggle-group",
      "tooltip",
    ]) {
      const bypass = lintFixture(
        `apps/desktop/ui/features/threads/bad-${primitive}.tsx`,
        `import { X } from "@/components/ui/${primitive}";\nexport { X };\n`,
      );
      expect(bypass.exitCode).not.toBe(0);
      expect(bypass.stderr).toContain("lint/style/noRestrictedImports");
    }
    const nonWrapperComponentBypass = lintFixture(
      "apps/desktop/ui/components/markdown/bad-tooltip.tsx",
      'import { Tooltip } from "@/components/ui/tooltip";\nexport { Tooltip };\n',
    );
    expect(nonWrapperComponentBypass.exitCode).not.toBe(0);
    expect(nonWrapperComponentBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    for (const [modulePath, symbol] of [
      ["@/components/ui/dialog", "DialogContent"],
      ["@/components/ui/popover", "PopoverContent"],
      ["@/components/ui/dropdown-menu", "DropdownMenuContent"],
    ] as const) {
      const rawOverlay = lintFixture(
        `apps/desktop/ui/features/threads/bad-${symbol}.tsx`,
        `import { ${symbol} } from "${modulePath}";\nexport { ${symbol} };\n`,
      );
      expect(rawOverlay.exitCode).not.toBe(0);
      expect(rawOverlay.stderr).toContain("lint/style/noRestrictedImports");
    }
    for (const target of [
      "apps/desktop/ui/features/threads/bad-forward-ref.tsx",
      "apps/desktop/ui/components/bad-forward-ref.tsx",
      "apps/desktop/ui/lib/bad-forward-ref.ts",
      "apps/desktop/test/bad-forward-ref.test.ts",
    ]) {
      const forwardRefImport = lintFixture(
        target,
        'import { forwardRef, type ForwardedRef } from "react";\nexport { forwardRef, type ForwardedRef };\n',
      );
      expect(forwardRefImport.exitCode).not.toBe(0);
      expect(forwardRefImport.stderr).toContain(
        "lint/style/noRestrictedImports",
      );
    }
    const allowedDialogContainer = lintFixture(
      "apps/desktop/ui/features/threads/ok-dialog.tsx",
      'import { Dialog, DialogHeader } from "@/components/ui/dialog";\nexport { Dialog, DialogHeader };\n',
    );
    expect(allowedDialogContainer.exitCode).toBe(0);
    const featureParentImport = lintFixture(
      "apps/desktop/ui/features/threads/bad-parent.ts",
      'import { x } from "../shared";\nexport { x };\n',
    );
    expect(featureParentImport.exitCode).not.toBe(0);
    expect(featureParentImport.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const featureTestImport = lintFixture(
      "apps/desktop/ui/features/threads/bad-test.ts",
      'import { x } from "#test/support/resetAppState";\nexport { x };\n',
    );
    expect(featureTestImport.exitCode).not.toBe(0);
    expect(featureTestImport.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const allowedWrapper = lintFixture(
      "apps/desktop/ui/components/Overlays.tsx",
      'import { DialogContent } from "@/components/ui/dialog";\nimport { Tooltip } from "@/components/ui/tooltip";\nexport { DialogContent, Tooltip };\n',
    );
    expect(allowedWrapper.exitCode).toBe(0);
    const wrapperReverseImport = lintFixture(
      "apps/desktop/ui/components/Overlays.tsx",
      'import { x } from "@/features/threads";\nexport { x };\n',
    );
    expect(wrapperReverseImport.exitCode).not.toBe(0);
    expect(wrapperReverseImport.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const featureBaseUiBypass = lintFixture(
      "apps/desktop/ui/features/workspace/bad-popover.tsx",
      'import { Popover } from "@base-ui/react/popover";\nexport { Popover };\n',
    );
    expect(featureBaseUiBypass.exitCode).not.toBe(0);
    expect(featureBaseUiBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const componentBaseUiBypass = lintFixture(
      "apps/desktop/ui/components/bad-switch.tsx",
      'import { Switch } from "@base-ui/react/switch";\nexport { Switch };\n',
    );
    expect(componentBaseUiBypass.exitCode).not.toBe(0);
    expect(componentBaseUiBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const allowedToasterBaseUi = lintFixture(
      "apps/desktop/ui/components/AppToaster.tsx",
      'import { Toast } from "@base-ui/react/toast";\nexport { Toast };\n',
    );
    expect(allowedToasterBaseUi.exitCode).toBe(0);
    const allowedToastStateBaseUi = lintFixture(
      "apps/desktop/ui/state/toast.ts",
      'import { Toast } from "@base-ui/react/toast";\nexport { Toast };\n',
    );
    expect(allowedToastStateBaseUi.exitCode).toBe(0);
    const toasterPopoverBypass = lintFixture(
      "apps/desktop/ui/components/AppToaster.tsx",
      'import { Popover } from "@base-ui/react/popover";\nexport { Popover };\n',
    );
    expect(toasterPopoverBypass.exitCode).not.toBe(0);
    expect(toasterPopoverBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const toastStatePopoverBypass = lintFixture(
      "apps/desktop/ui/state/toast.ts",
      'import { Popover } from "@base-ui/react/popover";\nexport { Popover };\n',
    );
    expect(toastStatePopoverBypass.exitCode).not.toBe(0);
    expect(toastStatePopoverBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const toasterButtonBypass = lintFixture(
      "apps/desktop/ui/components/AppToaster.tsx",
      'import { Button } from "@/components/ui/button";\nexport { Button };\n',
    );
    expect(toasterButtonBypass.exitCode).not.toBe(0);
    expect(toasterButtonBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const bridgeBaseUiBypass = lintFixture(
      "apps/desktop/ui/agent/bridge.ts",
      'import { Popover } from "@base-ui/react/popover";\nexport { Popover };\n',
    );
    expect(bridgeBaseUiBypass.exitCode).not.toBe(0);
    expect(bridgeBaseUiBypass.stderr).toContain(
      "lint/style/noRestrictedImports",
    );
    const mainBaseUiBypass = lintFixture(
      "apps/desktop/ui/main.tsx",
      'import { Popover } from "@base-ui/react/popover";\nexport { Popover };\n',
    );
    expect(mainBaseUiBypass.exitCode).not.toBe(0);
    expect(mainBaseUiBypass.stderr).toContain("lint/style/noRestrictedImports");
  }, 15_000);
});
