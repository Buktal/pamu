/**
 * Mirrors `.github/workflows/ci.yml` locally with dependency-safe parallel DAG stages:
 * Stage 1 (parallel): Biome lint, design tokens, structure rules, bidirectional contract/IPC
 * symmetry, and rustfmt.
 * Stage 2 (sequential): Claude bridge build (required by `pamu` Tauri resources), TypeScript
 * contract generation, and clean-diff verification.
 * Stage 3 (parallel DAG): license check, 3-way TypeScript type-checks, TypeScript tests, and
 * Rust Clippy + workspace/doc tests.
 */
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

// Locates a candidate executable filename inside `env.PATH` (or `env.Path` on Windows).
function findExecutableOnPath(
  fileName,
  env = process.env,
  exists = fs.existsSync,
) {
  const pathValue = env.PATH ?? env.Path ?? "";
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, fileName);
    if (exists(candidate)) {
      return candidate;
    }
  }
  return null;
}

// Resolves platform-safe executable and arguments for Bun binaries/shims on Windows without `shell: true`.
export function resolveCommand(
  command,
  args,
  { isWindows = IS_WINDOWS, env = process.env, exists = fs.existsSync } = {},
) {
  const isBunCommand = isWindows && (command === "bun" || command === "bunx");
  if (!isBunCommand) {
    return { executable: command, spawnArgs: args };
  }

  // Prefer native `bun.exe`/`bunx.exe` directly when installed, falling back to `bun.exe x` for `bunx`.
  const directExe = findExecutableOnPath(`${command}.exe`, env, exists);
  if (directExe) {
    return { executable: directExe, spawnArgs: args };
  }
  if (command === "bunx") {
    const bunExe = findExecutableOnPath("bun.exe", env, exists);
    if (bunExe) {
      return { executable: bunExe, spawnArgs: ["x", ...args] };
    }
  }

  const executable = env.ComSpec ?? "cmd.exe";
  const spawnArgs = ["/d", "/s", "/c", `${command}.cmd`, ...args];
  return { executable, spawnArgs };
}

// Probes whether `cargo nextest` is installed unless explicitly disabled via `PAMU_CI_NO_NEXTEST=1`.
export function hasCargoNextest(env = process.env) {
  if (env.PAMU_CI_NO_NEXTEST === "1") return false;
  const result = spawnSync("cargo", ["nextest", "--version"], {
    stdio: "ignore",
  });
  return !result.error && result.status === 0;
}

// Builds the Rust Clippy step pair (`--all-targets` + production 100-line cap) for `targetFlags`.
export function buildRustClippySteps(targetFlags = ["--workspace"]) {
  return [
    {
      index: 14,
      name: "Check Rust lints",
      command: "cargo",
      args: [
        "clippy",
        "--locked",
        ...targetFlags,
        "--all-targets",
        "--keep-going",
        "--",
        "-D",
        "warnings",
      ],
    },
    {
      index: 15,
      name: "Check Rust 100-line function limit",
      command: "cargo",
      args: [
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
      ],
    },
  ];
}

// Builds the Rust test step list for `targetFlags`, using `cargo nextest` + doctests when available.
export function buildRustTestSteps(
  useNextest,
  targetFlags = ["--workspace"],
  { includeDocTests = true } = {},
) {
  if (useNextest) {
    const steps = [
      {
        index: 16,
        name: "Run Rust workspace tests (cargo-nextest)",
        command: "cargo",
        args: ["nextest", "run", "--locked", ...targetFlags, "--no-fail-fast"],
      },
    ];
    if (includeDocTests) {
      steps.push({
        index: 16,
        name: "Run Rust doc tests",
        command: "cargo",
        args: ["test", "--locked", ...targetFlags, "--doc"],
      });
    }
    return steps;
  }
  return [
    {
      index: 16,
      name: "Run Rust workspace tests",
      command: "cargo",
      args: ["test", "--locked", ...targetFlags, "--no-fail-fast"],
    },
  ];
}

export const STAGE1_STATIC_STEPS = [
  {
    index: 1,
    name: "Check formatting and lint",
    command: "bunx",
    args: ["--no-install", "biome", "ci", "--error-on-warnings"],
  },
  {
    index: 2,
    name: "Check design system tokens",
    command: "bun",
    args: ["run", "check:design"],
  },
  {
    index: 3,
    name: "Check architecture and structure rules",
    command: "bun",
    args: ["run", "check:structure"],
  },
  {
    index: 4,
    name: "Check bidirectional IPC and contract symmetry",
    command: "bun",
    args: ["run", "check:contracts"],
  },
  {
    index: 5,
    name: "Check Rust formatting",
    command: "cargo",
    args: ["fmt", "--all", "--check"],
  },
];

const CONTRACTS_CLEAN_SCRIPT =
  "import { execFileSync } from 'node:child_process'; const dirty = execFileSync('git', ['status', '--porcelain', '--', 'packages/contracts'], { encoding: 'utf8' }).trim(); if (dirty) { console.error('Generated contracts out of sync:\\n' + dirty); process.exit(1); }";

export const STAGE2_BRIDGE_STEP = {
  index: 6,
  name: "Build Claude bridge",
  command: "bun",
  args: ["run", "build:claude"],
};

export const CONTRACTS_CLEAN_STEP = {
  index: 8,
  name: "Verify generated TypeScript contracts are clean",
  command: "bun",
  args: ["-e", CONTRACTS_CLEAN_SCRIPT],
};

export const STAGE2_CONTRACT_STEPS = [
  STAGE2_BRIDGE_STEP,
  {
    index: 7,
    name: "Build generated TypeScript contracts",
    command: "bun",
    args: ["run", "build:contracts"],
  },
  CONTRACTS_CLEAN_STEP,
];

const STAGE3_LICENSES_STEP = {
  index: 9,
  name: "Check third-party licenses and notices",
  command: "bun",
  args: ["run", "check:licenses"],
};

export const STAGE3_TYPECHECK_STEPS = [
  {
    index: 10,
    name: "Type-check the app",
    command: "bunx",
    args: ["--no-install", "tsc", "-b"],
  },
  {
    index: 11,
    name: "Type-check app tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "apps/desktop/tsconfig.test.json"],
  },
  {
    index: 12,
    name: "Type-check scripts and tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "scripts/tsconfig.json"],
  },
];

export const STAGE3_TS_TEST_STEP = {
  index: 13,
  name: "Run TypeScript tests",
  command: "bun",
  args: ["test"],
};

const [RUST_CLIPPY_STEP, RUST_CLIPPY_PROD_STEP] = buildRustClippySteps();

export { RUST_CLIPPY_PROD_STEP };

const TOTAL_LOGICAL_STEPS = 16;

// Runs a single CI step asynchronously, optionally buffering output when running in parallel with another track.
export function runStepAsync(step, { bufferOutput = true } = {}) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const { executable, spawnArgs } = resolveCommand(step.command, step.args);
    if (!bufferOutput) {
      console.log(`\n[${step.index}/${TOTAL_LOGICAL_STEPS}] ${step.name}`);
    }

    const child = spawn(executable, spawnArgs, {
      stdio: bufferOutput ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    const chunks = [];
    if (bufferOutput) {
      child.stdout.on("data", (chunk) => chunks.push(chunk));
      child.stderr.on("data", (chunk) => chunks.push(chunk));
    }
    child.on("error", (error) => {
      resolve({
        step,
        ok: false,
        exitCode: 1,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1),
        output: `Failed to launch ${executable}: ${error.message}\n`,
      });
    });
    child.on("close", (code) => {
      resolve({
        step,
        ok: code === 0,
        exitCode: code ?? 1,
        elapsedSec: ((Date.now() - startMs) / 1000).toFixed(1),
        output: bufferOutput ? Buffer.concat(chunks).toString("utf8") : "",
      });
    });
  });
}

// Runs a sequence of CI steps in order, stopping at the first failure and returning all step outcomes.
async function runTrackSequential(steps, { bufferOutput }) {
  const results = [];
  for (const step of steps) {
    const result = await runStepAsync(step, { bufferOutput });
    results.push(result);
    if (result.ok && !bufferOutput) {
      console.log(
        `Passed [${step.index}/${TOTAL_LOGICAL_STEPS}] ${step.name} (${result.elapsedSec}s)`,
      );
    }
    if (!result.ok) {
      return { ok: false, results, failed: result };
    }
  }
  return { ok: true, results, failed: null };
}

// Prints buffered outcomes for a completed parallel batch and returns the first failure (if any).
function printBufferedResults(results) {
  let firstFailure = null;
  for (const result of results) {
    if (result.ok) {
      console.log(
        `Passed [${result.step.index}/${TOTAL_LOGICAL_STEPS}] ${result.step.name} (${result.elapsedSec}s)`,
      );
    } else {
      firstFailure ??= result;
      console.error(
        `\nCI check failed at [${result.step.index}/${TOTAL_LOGICAL_STEPS}] ${result.step.name} (exit code ${result.exitCode}).`,
      );
      if (result.output.trim().length > 0) {
        process.stderr.write(result.output);
      }
    }
  }
  return firstFailure;
}

// Prints buffered outcomes for a completed parallel batch and exits if any step failed.
function reportBufferedResults(results) {
  const firstFailure = printBufferedResults(results);
  if (firstFailure) {
    process.exit(firstFailure.exitCode || 1);
  }
}

// Executes an independent list of steps concurrently and exits non-zero if any step fails.
export async function runParallelStepsCli(steps, { label }) {
  const suiteStartMs = Date.now();
  const results = await Promise.all(
    steps.map((step) => runStepAsync(step, { bufferOutput: true })),
  );
  let failed = false;

  for (const result of results) {
    if (result.ok) {
      console.log(`Passed ${result.step.name} (${result.elapsedSec}s)`);
    } else {
      failed = true;
      console.error(`\nFailed ${result.step.name} (${result.elapsedSec}s):`);
      if (result.output.trim().length > 0) {
        process.stderr.write(result.output);
      }
    }
  }

  const totalSec = ((Date.now() - suiteStartMs) / 1000).toFixed(2);
  if (failed) {
    console.error(`\n${label} failed in ${totalSec}s.`);
    process.exit(1);
  }
  console.log(`\nAll ${steps.length} ${label} passed in ${totalSec}s.`);
}

// Runs Rust Clippy (`--all-targets` + 100-line production limit) followed by workspace/doc tests.
async function runRustTrack(useNextest) {
  const clippyResult = await runStepAsync(RUST_CLIPPY_STEP, {
    bufferOutput: false,
  });
  if (clippyResult.ok) {
    console.log(
      `Passed [${clippyResult.step.index}/${TOTAL_LOGICAL_STEPS}] ${clippyResult.step.name} (${clippyResult.elapsedSec}s)`,
    );
  } else {
    return { ok: false, results: [clippyResult], failed: clippyResult };
  }

  const clippyProdResult = await runStepAsync(RUST_CLIPPY_PROD_STEP, {
    bufferOutput: false,
  });
  if (clippyProdResult.ok) {
    console.log(
      `Passed [${clippyProdResult.step.index}/${TOTAL_LOGICAL_STEPS}] ${clippyProdResult.step.name} (${clippyProdResult.elapsedSec}s)`,
    );
  } else {
    return {
      ok: false,
      results: [clippyResult, clippyProdResult],
      failed: clippyProdResult,
    };
  }

  const testsOutcome = await runTrackSequential(
    buildRustTestSteps(useNextest),
    {
      bufferOutput: false,
    },
  );
  return {
    ok: testsOutcome.ok,
    results: [clippyResult, clippyProdResult, ...testsOutcome.results],
    failed: testsOutcome.failed,
  };
}

// Runs the three-stage CI pipeline and exits non-zero on the first failing stage.
async function runCli() {
  const suiteStartMs = Date.now();

  console.log("Stage 1/3: Running fast static gates in parallel...");
  const stage1Results = await Promise.all(
    STAGE1_STATIC_STEPS.map((step) =>
      runStepAsync(step, { bufferOutput: true }),
    ),
  );
  reportBufferedResults(stage1Results);

  console.log(
    "\nStage 2/3: Building Claude bridge and syncing generated TypeScript contracts...",
  );
  const stage2 = await runTrackSequential(STAGE2_CONTRACT_STEPS, {
    bufferOutput: false,
  });
  if (!stage2.ok && stage2.failed) {
    console.error(
      `\nCI check failed at [${stage2.failed.step.index}/${TOTAL_LOGICAL_STEPS}] ${stage2.failed.step.name} (exit code ${stage2.failed.exitCode}).`,
    );
    process.exit(stage2.failed.exitCode || 1);
  }

  const useNextest = hasCargoNextest();
  console.log(
    `\nStage 3/3: Running Licenses, 3-way type-checks, TS tests, and Rust track (${useNextest ? "cargo-nextest" : "cargo test"}) in parallel...`,
  );

  const licensesPromise = runStepAsync(STAGE3_LICENSES_STEP, {
    bufferOutput: true,
  });
  const tsTestPromise = runStepAsync(STAGE3_TS_TEST_STEP, {
    bufferOutput: true,
  });
  const typecheckResultsPromise = Promise.all(
    STAGE3_TYPECHECK_STEPS.map((step) =>
      runStepAsync(step, { bufferOutput: true }),
    ),
  );
  const rustOutcomePromise = runRustTrack(useNextest);

  const [licensesResult, typecheckResults, tsTestResult, rustOutcome] =
    await Promise.all([
      licensesPromise,
      typecheckResultsPromise,
      tsTestPromise,
      rustOutcomePromise,
    ]);

  console.log("\nFrontend & license summary:");
  const frontendFailure = printBufferedResults([
    licensesResult,
    ...typecheckResults,
    tsTestResult,
  ]);

  if (!rustOutcome.ok && rustOutcome.failed) {
    console.error(
      `\nCI check failed at [${rustOutcome.failed.step.index}/${TOTAL_LOGICAL_STEPS}] ${rustOutcome.failed.step.name} (exit code ${rustOutcome.failed.exitCode}).`,
    );
  }
  const failingResult = frontendFailure ?? rustOutcome.failed;
  if (failingResult) {
    process.exit(failingResult.exitCode || 1);
  }

  const totalSec = ((Date.now() - suiteStartMs) / 1000).toFixed(1);
  console.log(`\nAll ${TOTAL_LOGICAL_STEPS} CI checks passed in ${totalSec}s.`);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await runCli();
}
