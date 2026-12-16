/**
 * Incremental local verification gate (`bun run check:changed`) that inspects Git changes
 * and runs only the affected frontend, script, contract, and Cargo crate checks in parallel,
 * falling back to full workspace verification whenever shared foundations change.
 */
import { execFileSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { hasCargoNextest, runStepAsync } from "./check-ci.mjs";

const RUST_CRATE_RULES = [
  { prefix: "core/provider-api/", packages: null, contracts: true },
  { prefix: "core/testing/", packages: null, contracts: false },
  { prefix: "core/adapters/support/", packages: null, contracts: false },
  {
    prefix: "core/runtime/",
    packages: ["pamu-agent-runtime", "pamu"],
    contracts: true,
  },
  {
    prefix: "core/adapters/acp/",
    packages: ["pamu-adapter-acp", "pamu-adapters"],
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
];

const RUST_GLOBAL_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "rust-toolchain.toml",
  "clippy.toml",
  "deny.toml",
]);

const FRONTEND_GLOBAL_FILES = new Set([
  "package.json",
  "bun.lock",
  "biome.json",
  "tsconfig.json",
  "tsconfig.base.json",
  "tsconfig.node.json",
]);

const LICENSE_FILES = new Set([
  "Cargo.toml",
  "Cargo.lock",
  "deny.toml",
  "package.json",
  "bun.lock",
  "apps/desktop/package.json",
  "core/adapters/claude/bridge/package.json",
  "core/adapters/claude/bridge/bun.lock",
  "THIRD-PARTY-NOTICES.md",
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

// Runs a Git subcommand and returns stdout lines, or an empty array when the ref does not exist.
function runGitLines(args, cwd) {
  try {
    const out = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return out.split(/\r?\n/).filter((line) => line.trim().length > 0);
  } catch {
    return [];
  }
}

// Collects changed repository paths from working tree edits or, when clean, commits ahead of base.
export function collectChangedFiles(cwd = process.cwd(), baseRef = null) {
  const workingTree = [
    ...runGitLines(["diff", "--name-only", "HEAD"], cwd),
    ...runGitLines(["ls-files", "--others", "--exclude-standard"], cwd),
  ];

  if (baseRef) {
    const againstBase = runGitLines(
      ["diff", "--name-only", `${baseRef}...HEAD`],
      cwd,
    );
    return normalizePaths([...againstBase, ...workingTree]);
  }

  if (workingTree.length > 0) {
    return normalizePaths(workingTree);
  }

  for (const fallbackBase of ["@{upstream}", "origin/main", "HEAD~1"]) {
    const committed = runGitLines(
      ["diff", "--name-only", `${fallbackBase}..HEAD`],
      cwd,
    );
    if (committed.length > 0) {
      return normalizePaths(committed);
    }
  }
  return [];
}

// Returns whether `file` belongs to the desktop frontend, contracts, or UI design spec surface.
function isFrontendPath(file) {
  return (
    file.startsWith("apps/desktop/ui/") ||
    file.startsWith("apps/desktop/test/") ||
    file.startsWith("packages/contracts/") ||
    file === "apps/desktop/package.json" ||
    file === "apps/desktop/tsconfig.json" ||
    file === "apps/desktop/tsconfig.test.json" ||
    file === "apps/desktop/vite.config.ts" ||
    file === "DESIGN.md"
  );
}

// Updates `scopes` in place for one normalized repository path.
function applyChangedFile(scopes, file) {
  if (LICENSE_FILES.has(file)) {
    scopes.licenses = true;
  }
  if (file.startsWith("core/adapters/claude/bridge/")) {
    scopes.buildClaudeBridge = true;
    scopes.fastStatic = true;
    scopes.rustPackages.add("pamu-adapter-claude");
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
    return;
  }
  if (isFrontendPath(file)) {
    scopes.fastStatic = true;
    scopes.frontendTypecheck = true;
    scopes.frontendTests = true;
    if (file === "DESIGN.md") scopes.scriptsTests = true;
    return;
  }
  if (file.startsWith("scripts/") || file.startsWith(".github/")) {
    scopes.fastStatic = true;
    scopes.scriptsTypecheck = true;
    scopes.scriptsTests = true;
    return;
  }
  const rustRule = RUST_CRATE_RULES.find((rule) =>
    file.startsWith(rule.prefix),
  );
  if (rustRule) {
    scopes.fastStatic = true;
    scopes.rustFmt = true;
    if (rustRule.contracts) scopes.contractsSync = true;
    if (rustRule.packages === null) {
      scopes.rustFullWorkspace = true;
    } else {
      for (const pkg of rustRule.packages) scopes.rustPackages.add(pkg);
    }
    return;
  }
  if (file.startsWith("docs/") || file.endsWith(".md")) {
    scopes.docsTests = true;
  }
}

// Classifies a list of changed paths into exact affected verification scopes.
export function classifyChangedScopes(changedFiles) {
  const scopes = {
    fastStatic: false,
    frontendTypecheck: false,
    frontendTests: false,
    scriptsTypecheck: false,
    scriptsTests: false,
    docsTests: false,
    buildClaudeBridge: false,
    licenses: false,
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

// Builds concrete verification step lists from classified change scopes.
export function planChangedChecks(changedFiles, { useNextest = true } = {}) {
  const scopes = classifyChangedScopes(changedFiles);
  const steps = [];
  let nextIndex = 1;
  const add = (name, command, args) => {
    steps.push({ index: nextIndex++, name, command, args });
  };

  if (scopes.fastStatic) {
    add("Fast static gates", "bun", ["run", "check:fast"]);
  }
  if (scopes.rustFmt) {
    add("Check Rust formatting", "cargo", ["fmt", "--all", "--check"]);
  }
  if (scopes.buildClaudeBridge) {
    add("Build Claude bridge", "bun", ["run", "build:claude"]);
  }
  if (scopes.contractsSync) {
    add("Verify generated TypeScript contracts", "bun", [
      "run",
      "build:contracts",
    ]);
  }
  if (scopes.licenses) {
    add("Check third-party licenses", "bun", ["run", "check:licenses"]);
  }
  if (scopes.frontendTypecheck) {
    add("Type-check desktop app and tests", "bun", ["run", "typecheck"]);
  } else if (scopes.scriptsTypecheck) {
    add("Type-check scripts and tests", "bunx", [
      "--no-install",
      "tsc",
      "-p",
      "scripts/tsconfig.json",
    ]);
  }
  if (scopes.frontendTests && scopes.scriptsTests) {
    add("Run TypeScript tests", "bun", ["test"]);
  } else if (scopes.frontendTests) {
    add("Run desktop TypeScript tests", "bun", ["test", "apps/desktop/test"]);
  } else if (scopes.scriptsTests) {
    add("Run scripts TypeScript tests", "bun", ["test", "scripts/test"]);
  } else if (scopes.docsTests) {
    add("Verify docs and release invariants", "bun", [
      "test",
      "scripts/test/early-preview-docs.test.ts",
      "scripts/test/release-scripts.test.ts",
    ]);
  }

  const runRust = scopes.rustFullWorkspace || scopes.rustPackages.size > 0;
  if (runRust) {
    const targetFlags = scopes.rustFullWorkspace
      ? ["--workspace"]
      : [...scopes.rustPackages].sort().flatMap((pkg) => ["-p", pkg]);
    add("Check Rust lints", "cargo", [
      "clippy",
      "--locked",
      ...targetFlags,
      "--all-targets",
      "--keep-going",
      "--",
      "-D",
      "warnings",
    ]);
    add("Check Rust 100-line function limit", "cargo", [
      "clippy",
      "--locked",
      ...targetFlags,
      "--lib",
      "--bins",
      "--keep-going",
      "--",
      "-D",
      "warnings",
      "-D",
      "clippy::too_many_lines",
    ]);
    if (useNextest) {
      add("Run affected Rust tests (cargo-nextest)", "cargo", [
        "nextest",
        "run",
        "--locked",
        ...targetFlags,
        "--no-fail-fast",
      ]);
    } else {
      add("Run affected Rust tests", "cargo", [
        "test",
        "--locked",
        ...targetFlags,
        "--no-fail-fast",
      ]);
    }
  }

  return { scopes, steps };
}

// Parses optional `--base <ref>` CLI flag.
function parseBaseRef(argv) {
  const flagIndex = argv.indexOf("--base");
  if (flagIndex !== -1 && argv[flagIndex + 1]) {
    return argv[flagIndex + 1];
  }
  return null;
}

// Runs incremental verification steps for all currently changed files and prints a unified summary.
async function runCli() {
  const startMs = Date.now();
  const baseRef = parseBaseRef(process.argv.slice(2));
  const changedFiles = collectChangedFiles(process.cwd(), baseRef);

  if (changedFiles.length === 0) {
    console.log("No changed files detected; nothing to verify.");
    return;
  }

  const useNextest = hasCargoNextest();
  const { steps } = planChangedChecks(changedFiles, { useNextest });
  if (steps.length === 0) {
    console.log(
      `Detected ${changedFiles.length} changed file(s) outside verification scopes; skipping.`,
    );
    return;
  }

  console.log(
    `check:changed detected ${changedFiles.length} file(s); running ${steps.length} targeted check(s)...`,
  );

  // Separate Cargo steps (serialized on Cargo lock) from independent JS/Bun steps (parallel).
  const cargoSteps = steps.filter(
    (step) => step.command === "cargo" || step.args.includes("build:contracts"),
  );
  const nonCargoSteps = steps.filter((step) => !cargoSteps.includes(step));

  const runCargoSequential = async () => {
    const outcomes = [];
    for (const step of cargoSteps) {
      outcomes.push(await runStepAsync(step, { bufferOutput: true }));
    }
    return outcomes;
  };

  const [nonCargoResults, cargoResults] = await Promise.all([
    Promise.all(
      nonCargoSteps.map((step) => runStepAsync(step, { bufferOutput: true })),
    ),
    runCargoSequential(),
  ]);

  const allResults = [...nonCargoResults, ...cargoResults].sort(
    (a, b) => a.step.index - b.step.index,
  );
  const failures = [];
  for (const result of allResults) {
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
      `\ncheck:changed failed (${failures.length}/${allResults.length} checks failed in ${totalSec}s):`,
    );
    for (const fail of failures) {
      console.error(`  - ${fail.step.name} (exit ${fail.exitCode})`);
    }
    process.exit(1);
  }

  console.log(
    `\nAll ${allResults.length} targeted changed checks passed in ${totalSec}s.`,
  );
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await runCli();
}
