/**
 * Runs all fast sub-second static gates (Biome lint/format, DESIGN.md tokens, architecture/structure
 * rules, and bidirectional IPC/contract symmetry) in parallel for tight-loop development self-checks
 * before running the full `check:ci` suite.
 */
import { runParallelStepsCli, STAGE1_STATIC_STEPS } from "./check-ci.mjs";

await runParallelStepsCli(STAGE1_STATIC_STEPS.slice(0, 4), {
  label: "fast static checks",
});
