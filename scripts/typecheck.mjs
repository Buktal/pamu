/**
 * Runs the unified workspace TypeScript project-reference build (`tsc -b` covering contracts,
 * desktop app/tests, Claude bridge/tests, Vite config, and scripts/tests) in a single incremental pass.
 */
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { ensureBridgeDependencies } from "./build-claude-bridge.mjs";
import { runParallelStepsCli, STAGE3_TYPECHECK_STEPS } from "./check-ci.mjs";

const currentFile = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === currentFile) {
  // The Claude bridge is a standalone package; its sources type-check against its own `node_modules`.
  ensureBridgeDependencies();
  await runParallelStepsCli(STAGE3_TYPECHECK_STEPS, {
    label: "TypeScript checks",
  });
}
