/**
 * Incremental local verification gate (`bun run check:changed`) that inspects Git changes
 * and runs only the affected frontend, script, contract, and Cargo crate checks in dependency-safe
 * stages, falling back to full workspace verification whenever shared foundations change.
 */
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import {
  buildRustClippySteps,
  buildRustTestSteps,
  CONTRACTS_CLEAN_STEP,
  hasCargoNextest,
  runStepAsync,
  STAGE2_BRIDGE_STEP,
} from "./check-ci.mjs";

const RUST_CRATE_RULES = [
  { prefix: "core/platform/", packages: null, contracts: false },
  { prefix: "core/provider-api/", packages: null, contracts: true },
  { prefix: "core/runtime/", packages: null, contracts: true },
  { prefix: "core/testing/", packages: null, contracts: false },
  { prefix: "core/adapters/support/", packages: null, contracts: false },
  {
    prefix: "core/adapters/acp/",
    packages: ["pamu-adapter-acp", "pamu-adapter-antigravity", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/antigravity/",
    packages: ["pamu-adapter-antigravity", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/claude/",
    packages: ["pamu-adapter-claude", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/codex/",
    packages: ["pamu-adapter-codex", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/opencode/",
    packages: ["pamu-adapter-opencode", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/pi/",
    packages: ["pamu-adapter-pi", "pamu-adapters"],
    contracts: false,
  },
  {
    prefix: "core/adapters/registry/",
    packages: ["pamu-adapters", "pamu"],
    contracts: false,
  },
  {
    prefix: "apps/desktop/src-tauri/",
    packages: ["pamu"],
    contracts: false,
  },
  {
    prefix: "xtask/",
    packages: ["xtask"],
    contracts: false,
  },
];

const RUST_GLOBAL_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "clippy.toml",
]);

const FRONTEND_GLOBAL_FILES = new Set([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "biome.json",
  "commitlint.config.mjs",
  "tsconfig.json",
  "packages/tsconfig/base.json",
  "packages/tsconfig/package.json",
  "tsconfig.node.json",
]);

// Normalizes raw Git file paths to POSIX-style unique sorted strings.
function normalizePaths(rawPaths) {
  return [
    ...new Set(
      rawPaths
        .map((item) => item.trim().replace(/\\/g, "/"))
        .filter((item) => item.length > 0),
    ),
  ].sort();
}

// Returns whether `ref` resolves to a valid Git commit in `cwd`.
function gitRefExists(ref, cwd) {
  const result = spawnSync(
    "git",
    ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
    {
      cwd,
      stdio: "ignore",
    },
  );
  return !result.error && result.status === 0;
}

// Runs a NUL-delimited Git file-listing command and returns decoded path strings.
function runGitZPaths(args, cwd) {
  const out = execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return out.split("\0").filter((entry) => entry.length > 0);
}

// Resolves the first existing base ref from `candidates`, or null when none exist.
function resolveFirstBaseRef(candidates, cwd) {
  for (const ref of candidates) {
    if (gitRefExists(ref, cwd)) {
      return ref;
    }
  }
  return null;
}

/**
 * Collects changed repository paths for default local iteration, `--base <ref>`, or `--pre-push`.
 * @param {string} [cwd]
 * @param {{ baseRef?: string | null; prePush?: boolean }} [options]
 */
export function collectChangedFiles(
  cwd = process.cwd(),
  { baseRef = null, prePush = false } = {},
) {
  if (baseRef !== null) {
    if (!gitRefExists(baseRef, cwd)) {
      throw new Error(`Invalid --base Git ref: ${baseRef}`);
    }
    const againstBase = runGitZPaths(
      ["diff", "--name-only", "--no-renames", "-z", `${baseRef}...HEAD`],
      cwd,
    );
    if (prePush) {
      return normalizePaths(againstBase);
    }
    const workingTree = [
      ...runGitZPaths(
        ["diff", "--name-only", "--no-renames", "-z", "HEAD"],
        cwd,
      ),
      ...runGitZPaths(
        ["ls-files", "--others", "--exclude-standard", "-z"],
        cwd,
      ),
    ];
    return normalizePaths([...againstBase, ...workingTree]);
  }

  const resolvedBase = resolveFirstBaseRef(
    ["@{upstream}", "origin/main", "HEAD~1"],
    cwd,
  );
  const committed = resolvedBase
    ? runGitZPaths(
        ["diff", "--name-only", "--no-renames", "-z", `${resolvedBase}...HEAD`],
        cwd,
      )
    : [];

  if (prePush) {
    return normalizePaths(committed);
  }

  const workingTree = [
    ...runGitZPaths(["diff", "--name-only", "--no-renames", "-z", "HEAD"], cwd),
    ...runGitZPaths(["ls-files", "--others", "--exclude-standard", "-z"], cwd),
  ];
  return normalizePaths([...committed, ...workingTree]);
}

// Returns whether `file` is a production Rust source file subject to `super::super::` path checks.
function isProductionRustPath(file) {
  if (!file.endsWith(".rs")) return false;
  if (file.endsWith("/tests.rs") || file.endsWith("_tests.rs")) return false;
  return !file.includes("/tests/");
}

// Returns whether `file` belongs to the desktop frontend, contracts, or UI design spec surface.
function isFrontendPath(file) {
  return (
    file.startsWith("apps/desktop/ui/") ||
    file.startsWith("apps/desktop/test/") ||
    file.startsWith("packages/contracts/") ||
    file === "apps/desktop/package.json" ||
    file === "apps/desktop/index.html" ||
    file === "apps/desktop/tsconfig.json" ||
    file === "apps/desktop/tsconfig.test.json" ||
    file === "apps/desktop/vite.config.ts" ||
    file === "DESIGN.md"
  );
}

// Returns whether `file` is any repository `tsconfig*.json` manifest.
function isTsconfigFile(file) {
  return (
    file === "tsconfig.json" ||
    /^tsconfig\.[^/]+\.json$/.test(file) ||
    file.endsWith("/tsconfig.json") ||
    /\/tsconfig\.[^/]+\.json$/.test(file)
  );
}

// Applies Rust crate rule scoping when `file` matches a known Rust crate prefix.
function applyRustCrateChange(scopes, file) {
  const rustRule = RUST_CRATE_RULES.find((rule) =>
    file.startsWith(rule.prefix),
  );
  if (!rustRule) return false;
  scopes.fastStatic = true;
  scopes.rustFmt = true;
  if (file.endsWith("/Cargo.toml") || isProductionRustPath(file)) {
    scopes.pathAnchoringTests = true;
  }
  if (rustRule.contracts) scopes.contractsSync = true;
  if (file === "core/runtime/src/host_contracts/settings.rs") {
    scopes.docsTests = true;
  }
  if (rustRule.packages === null) {
    scopes.rustFullWorkspace = true;
  } else {
    for (const pkg of rustRule.packages) scopes.rustPackages.add(pkg);
  }
  return true;
}

// Updates `scopes` in place for one normalized repository path.
function applyChangedFile(scopes, file) {
  if (file.startsWith("packages/claude-bridge/")) {
    scopes.buildClaudeBridge = true;
    scopes.bridgeTests = true;
    scopes.fastStatic = true;
    if (isTsconfigFile(file)) scopes.pathAnchoringTests = true;
    scopes.rustPackages.add("pamu-adapter-claude");
    scopes.rustPackages.add("pamu-adapters");
    return;
  }
  if (
    RUST_GLOBAL_FILES.has(file) ||
    file.startsWith(".cargo/") ||
    file.startsWith(".config/")
  ) {
    scopes.fastStatic = true;
    scopes.rustFmt = true;
    scopes.rustFullWorkspace = true;
    scopes.contractsSync = true;
    return;
  }
  if (FRONTEND_GLOBAL_FILES.has(file)) {
    scopes.fastStatic = true;
    scopes.frontendTypecheck = true;
    scopes.frontendTests = true;
    scopes.scriptsTypecheck = true;
    scopes.scriptsTests = true;
    if (
      file === "package.json" ||
      file === "bun.lock" ||
      file === "tsconfig.json" ||
      file === "packages/tsconfig/base.json" ||
      file === "packages/tsconfig/package.json"
    ) {
      scopes.buildClaudeBridge = true;
      scopes.bridgeTests = true;
    }
    return;
  }
  if (isFrontendPath(file)) {
    scopes.fastStatic = true;
    scopes.frontendTypecheck = true;
    scopes.frontendTests = true;
    if (isTsconfigFile(file)) scopes.pathAnchoringTests = true;
    if (file.startsWith("packages/contracts/")) {
      scopes.contractsSync = true;
      scopes.buildClaudeBridge = true;
      scopes.bridgeTests = true;
      scopes.docsTests = true;
    }
    if (file === "apps/desktop/ui/lib/shortcuts.ts") scopes.docsTests = true;
    if (file === "DESIGN.md") scopes.scriptsTests = true;
    return;
  }
  if (
    file.startsWith("scripts/") ||
    file.startsWith(".github/") ||
    file === "docker/ci.Dockerfile"
  ) {
    scopes.fastStatic = true;
    scopes.scriptsTypecheck = true;
    scopes.scriptsTests = true;
    if (file === "scripts/build-claude-bridge.mjs") {
      scopes.buildClaudeBridge = true;
    }
    return;
  }
  if (applyRustCrateChange(scopes, file)) return;
  if (isTsconfigFile(file)) {
    scopes.fastStatic = true;
    scopes.frontendTypecheck = true;
    scopes.pathAnchoringTests = true;
    return;
  }
  if (file === "cliff.toml") {
    scopes.fastStatic = true;
    scopes.docsTests = true;
    scopes.scriptsTests = true;
    return;
  }
  if (file.startsWith("docs/") || file.endsWith(".md")) {
    scopes.fastStatic = true;
    scopes.docsTests = true;
  }
}

// Classifies a list of changed paths into exact affected verification scopes.
export function classifyChangedScopes(changedFiles) {
  const scopes = {
    fastStatic: false,
    frontendTypecheck: false,
    frontendTests: false,
    bridgeTests: false,
    scriptsTypecheck: false,
    scriptsTests: false,
    pathAnchoringTests: false,
    docsTests: false,
    buildClaudeBridge: false,
    rustFmt: false,
    contractsSync: false,
    rustFullWorkspace: false,
    rustPackages: new Set(),
  };

  for (const file of changedFiles) {
    applyChangedFile(scopes, file);
  }
  return scopes;
}

// Appends TypeScript type-check and test steps for `scopes`.
function appendTypeScriptSteps(scopes, add) {
  if (scopes.frontendTypecheck || scopes.bridgeTests) {
    add("Type-check workspace projects", "bun", ["run", "typecheck"]);
  } else if (scopes.scriptsTypecheck) {
    add("Type-check scripts and tests", "bunx", [
      "--no-install",
      "tsc",
      "-b",
      "scripts/tsconfig.json",
    ]);
  }
  if (scopes.frontendTests && scopes.scriptsTests) {
    add("Run TypeScript tests", "bun", ["test"]);
  } else {
    if (scopes.frontendTests) {
      add("Run desktop TypeScript tests", "bun", ["test", "apps/desktop/test"]);
    }
    if (scopes.scriptsTests) {
      add("Run scripts TypeScript tests", "bun", ["test", "scripts/test"]);
    }
    if (scopes.bridgeTests) {
      add("Run Claude bridge TypeScript tests", "bun", [
        "test",
        "packages/claude-bridge/test",
      ]);
    }
    if (!scopes.scriptsTests && scopes.pathAnchoringTests) {
      add("Verify single-source path anchoring invariants", "bun", [
        "test",
        "scripts/test/path-anchoring.test.ts",
      ]);
    }
    if (!scopes.scriptsTests && scopes.docsTests) {
      add("Verify docs and release invariants", "bun", ["run", "test:docs"]);
    }
  }
}

// Builds dependency-safe staged verification steps from classified change scopes.
export function planChangedChecks(changedFiles, { useNextest = true } = {}) {
  const scopes = classifyChangedScopes(changedFiles);
  const preSteps = [];
  const parallelSteps = [];
  const cargoSteps = [];
  let nextIndex = 1;

  const pushStep = (bucket, name, command, args) => {
    bucket.push({ index: nextIndex++, name, command, args });
  };

  const runRust = scopes.rustFullWorkspace || scopes.rustPackages.size > 0;
  const needsBridgeFirst =
    scopes.buildClaudeBridge ||
    scopes.contractsSync ||
    scopes.rustFullWorkspace ||
    scopes.rustPackages.has("pamu") ||
    scopes.rustPackages.has("pamu-adapter-claude");

  if (needsBridgeFirst) {
    pushStep(
      preSteps,
      STAGE2_BRIDGE_STEP.name,
      STAGE2_BRIDGE_STEP.command,
      STAGE2_BRIDGE_STEP.args,
    );
  }
  if (scopes.contractsSync) {
    pushStep(preSteps, "Build generated TypeScript contracts", "bun", [
      "run",
      "build:contracts",
    ]);
    pushStep(
      preSteps,
      CONTRACTS_CLEAN_STEP.name,
      CONTRACTS_CLEAN_STEP.command,
      CONTRACTS_CLEAN_STEP.args,
    );
  }

  if (scopes.fastStatic) {
    pushStep(parallelSteps, "Fast static gates", "bun", ["run", "check:fast"]);
  }
  appendTypeScriptSteps(scopes, (name, cmd, args) =>
    pushStep(parallelSteps, name, cmd, args),
  );

  if (scopes.rustFmt) {
    pushStep(cargoSteps, "Check Rust formatting", "cargo", [
      "fmt",
      "--all",
      "--check",
    ]);
  }
  if (runRust) {
    const targetFlags = scopes.rustFullWorkspace
      ? ["--workspace"]
      : [...scopes.rustPackages].sort().flatMap((pkg) => ["-p", pkg]);
    for (const clippyStep of buildRustClippySteps(targetFlags)) {
      pushStep(
        cargoSteps,
        clippyStep.name,
        clippyStep.command,
        clippyStep.args,
      );
    }
    for (const testStep of buildRustTestSteps(useNextest, targetFlags)) {
      pushStep(cargoSteps, testStep.name, testStep.command, testStep.args);
    }
  }

  const steps = [...preSteps, ...parallelSteps, ...cargoSteps];
  return { scopes, preSteps, parallelSteps, cargoSteps, steps };
}

// Parses CLI flags (`--pre-push`, `--base <ref>`, `--base=<ref>`), failing closed on malformed input.
export function parseChangedArgs(argv) {
  let baseRef = null;
  let prePush = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pre-push") {
      prePush = true;
    } else if (arg === "--base") {
      const value = argv[i + 1];
      if (!value || value.startsWith("-")) {
        throw new Error("Missing Git ref value after --base");
      }
      baseRef = value;
      i += 1;
    } else if (arg.startsWith("--base=")) {
      const value = arg.slice("--base=".length);
      if (!value) {
        throw new Error("Missing Git ref value after --base=");
      }
      baseRef = value;
    } else {
      throw new Error(`Unknown check:changed argument: ${arg}`);
    }
  }
  return { baseRef, prePush };
}

// Runs staged incremental verification for all changed files and prints a unified summary.
async function runCli() {
  const startMs = Date.now();
  const options = parseChangedArgs(process.argv.slice(2));
  const changedFiles = collectChangedFiles(process.cwd(), options);

  if (changedFiles.length === 0) {
    console.log("No changed files detected; nothing to verify.");
    return;
  }

  const useNextest = hasCargoNextest();
  const { preSteps, parallelSteps, cargoSteps, steps } = planChangedChecks(
    changedFiles,
    { useNextest },
  );
  if (steps.length === 0) {
    console.log(
      `Detected ${changedFiles.length} changed file(s) outside verification scopes; skipping.`,
    );
    return;
  }

  console.log(
    `check:changed detected ${changedFiles.length} file(s); running ${steps.length} targeted check(s)...`,
  );

  const preResults = [];
  for (const step of preSteps) {
    const res = await runStepAsync(step, { bufferOutput: true });
    preResults.push(res);
    if (!res.ok) {
      console.error(
        `\nFailed ${res.step.name} (${res.elapsedSec}s, exit ${res.exitCode}):`,
      );
      if (res.output.trim().length > 0) process.stderr.write(res.output);
      process.exit(res.exitCode || 1);
    }
    console.log(`Passed ${res.step.name} (${res.elapsedSec}s)`);
  }

  const runCargoSequential = async () => {
    const outcomes = [];
    for (const step of cargoSteps) {
      outcomes.push(await runStepAsync(step, { bufferOutput: true }));
    }
    return outcomes;
  };

  const [parallelResults, cargoResults] = await Promise.all([
    Promise.all(
      parallelSteps.map((step) => runStepAsync(step, { bufferOutput: true })),
    ),
    runCargoSequential(),
  ]);

  const stageResults = [...parallelResults, ...cargoResults].sort(
    (a, b) => a.step.index - b.step.index,
  );
  const failures = [];
  for (const result of stageResults) {
    if (result.ok) {
      console.log(`Passed ${result.step.name} (${result.elapsedSec}s)`);
    } else {
      failures.push(result);
      console.error(
        `\nFailed ${result.step.name} (${result.elapsedSec}s, exit ${result.exitCode}):`,
      );
      if (result.output.trim().length > 0) {
        process.stderr.write(result.output);
      }
    }
  }

  const totalSec = ((Date.now() - startMs) / 1000).toFixed(1);
  if (failures.length > 0) {
    console.error(
      `\ncheck:changed failed (${failures.length}/${steps.length} checks failed in ${totalSec}s):`,
    );
    for (const fail of failures) {
      console.error(`  - ${fail.step.name} (exit ${fail.exitCode})`);
    }
    process.exit(1);
  }

  console.log(
    `\nAll ${steps.length} targeted changed checks passed in ${totalSec}s.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  try {
    await runCli();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
