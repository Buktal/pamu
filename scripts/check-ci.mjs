/**
 * Mirrors `.github/workflows/ci.yml` locally with dependency-safe parallel stages:
 * Stage 1 (parallel): Biome lint, design tokens, structure rules, and rustfmt.
 * Stage 2 (sequential): TypeScript contract generation and clean-diff verification.
 * Stage 3 (parallel tracks): Frontend build/typecheck/tests alongside Rust Clippy and workspace tests
 * (automatically using `cargo nextest` when installed, with seamless fallback to `cargo test`).
 */
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const IS_WINDOWS = process.platform === "win32";

// Resolves platform-safe executable and arguments for Bun shims on Windows without `shell: true`.
export function resolveCommand(command, args) {
  const isBunShim = IS_WINDOWS && (command === "bun" || command === "bunx");
  const executable = isBunShim ? (process.env.ComSpec ?? "cmd.exe") : command;
  const spawnArgs = isBunShim
    ? ["/d", "/s", "/c", `${command}.cmd`, ...args]
    : args;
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

// Builds the Rust workspace test step list, using `cargo nextest` + doctests when available.
export function buildRustTestSteps(useNextest) {
  if (useNextest) {
    return [
      {
        index: 14,
        name: "Run Rust workspace tests (cargo-nextest)",
        command: "cargo",
        args: ["nextest", "run", "--locked", "--workspace", "--no-fail-fast"],
      },
      {
        index: 14,
        name: "Run Rust doc tests",
        command: "cargo",
        args: ["test", "--locked", "--workspace", "--doc"],
      },
    ];
  }
  return [
    {
      index: 14,
      name: "Run Rust workspace tests",
      command: "cargo",
      args: ["test", "--locked", "--workspace", "--no-fail-fast"],
    },
  ];
}

const STAGE1_STATIC_STEPS = [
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
    name: "Check Rust formatting",
    command: "cargo",
    args: ["fmt", "--all", "--check"],
  },
];

const STAGE2_CONTRACT_STEPS = [
  {
    index: 5,
    name: "Build generated TypeScript contracts",
    command: "bun",
    args: ["run", "build:contracts"],
  },
  {
    index: 6,
    name: "Verify generated TypeScript contracts are clean",
    command: "git",
    args: ["diff", "--exit-code", "--", "packages/contracts"],
  },
];

const STAGE3_FRONTEND_STEPS = [
  {
    index: 7,
    name: "Build Claude bridge",
    command: "bun",
    args: ["run", "build:claude"],
  },
  {
    index: 8,
    name: "Check third-party licenses and notices",
    command: "bun",
    args: ["run", "check:licenses"],
  },
  {
    index: 9,
    name: "Type-check the app",
    command: "bunx",
    args: ["--no-install", "tsc", "-b"],
  },
  {
    index: 10,
    name: "Type-check app tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "apps/desktop/tsconfig.test.json"],
  },
  {
    index: 11,
    name: "Type-check scripts and tests",
    command: "bunx",
    args: ["--no-install", "tsc", "-p", "scripts/tsconfig.json"],
  },
  {
    index: 12,
    name: "Run TypeScript tests",
    command: "bun",
    args: ["test"],
  },
];

const TOTAL_LOGICAL_STEPS = 14;

// Runs a single CI step asynchronously, optionally buffering output when running in parallel with another track.
function runStepAsync(step, { bufferOutput }) {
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

// Prints buffered outcomes for a completed parallel step or track and exits if any step failed.
function reportBufferedResults(results) {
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
  if (firstFailure) {
    process.exit(firstFailure.exitCode || 1);
  }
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

  console.log("\nStage 2/3: Syncing generated TypeScript contracts...");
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
  const rustTrackSteps = [
    {
      index: 13,
      name: "Check Rust lints",
      command: "cargo",
      args: [
        "clippy",
        "--locked",
        "--workspace",
        "--all-targets",
        "--",
        "-D",
        "warnings",
      ],
    },
    ...buildRustTestSteps(useNextest),
  ];

  console.log(
    `\nStage 3/3: Running Frontend track and Rust track (${useNextest ? "cargo-nextest" : "cargo test"}) in parallel...`,
  );
  const [frontendOutcome, rustOutcome] = await Promise.all([
    runTrackSequential(STAGE3_FRONTEND_STEPS, { bufferOutput: true }),
    runTrackSequential(rustTrackSteps, { bufferOutput: false }),
  ]);

  console.log("\nFrontend track summary:");
  reportBufferedResults(frontendOutcome.results);
  if (!rustOutcome.ok && rustOutcome.failed) {
    console.error(
      `\nCI check failed at [${rustOutcome.failed.step.index}/${TOTAL_LOGICAL_STEPS}] ${rustOutcome.failed.step.name} (exit code ${rustOutcome.failed.exitCode}).`,
    );
    process.exit(rustOutcome.failed.exitCode || 1);
  }

  const totalSec = ((Date.now() - suiteStartMs) / 1000).toFixed(1);
  console.log(`\nAll ${TOTAL_LOGICAL_STEPS} CI checks passed in ${totalSec}s.`);
}

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  await runCli();
}
