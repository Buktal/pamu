// Computes GitHub Actions CI job flags from Moon's affected-task graph and changed file list.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const FRONTEND_CI_TARGETS = [
  "workspace:lint",
  "workspace:ast-grep-test",
  "workspace:ast-grep-scan",
  "workspace:depcruise",
  "workspace:knip",
  "workspace:docs-links",
  "workspace:repo-invariants",
  "workspace:check-ipc-coverage",
  "claude-bridge:build",
  "workspace:typecheck",
  "claude-bridge:test",
  "desktop:test",
  "workspace:scripts-test",
];

const CORE_FRONTEND_TASKS = [
  "workspace:ast-grep-test",
  "workspace:ast-grep-scan",
  "workspace:ast-grep",
  "workspace:depcruise",
  "workspace:knip",
  "workspace:check-ipc-coverage",
  "workspace:typecheck",
  "claude-bridge:build",
  "claude-bridge:test",
  "desktop:typecheck",
  "desktop:build",
  "desktop:test",
];

const RUST_LINT_TASKS = [
  "workspace:rust-fmt",
  "workspace:cargo-deny",
  "workspace:cargo-shear",
  "workspace:rust-deps",
  "workspace:rust-check-prod",
  "workspace:rust-clippy",
];

const RUST_TEST_TASKS = ["workspace:rust-test", "workspace:contracts-check"];
const WORKFLOW_LINT_TASKS = [
  "workspace:actionlint",
  "workspace:zizmor",
  "workspace:workflow-lint",
  "workspace:shellcheck",
  "workspace:pwsh-lint",
  "workspace:script-lint",
];
const DOCS_TASKS = [
  "workspace:docs-test",
  "workspace:docs-links",
  "workspace:repo-invariants-docs",
];

// Returns true when a POSIX path belongs solely to documentation or release changelog config.
const isDocsOnlyFile = (filePath) =>
  filePath.startsWith("docs/") ||
  filePath.endsWith(".md") ||
  filePath === ".config/cliff.toml";

// Maps Moon affected task IDs and changed files to CI job flags with fail-safe base_sha clearing.
export function planCiJobs(affectedTaskIds, changedFiles, resolvedBaseSha) {
  const tasks = new Set(affectedTaskIds);
  const changed = changedFiles.map((line) => line.trim()).filter(Boolean);
  const hasAny = (list) => list.some((task) => tasks.has(task));
  const allDocsOnly = changed.length > 0 && changed.every(isDocsOnlyFile);

  const workflowLint = hasAny(WORKFLOW_LINT_TASKS);
  const docs = hasAny(DOCS_TASKS);
  const rustLint = hasAny(RUST_LINT_TASKS);
  const rustTest = hasAny(RUST_TEST_TASKS);
  const desktopBuild = tasks.has("desktop:build");
  let frontend =
    hasAny(CORE_FRONTEND_TASKS) ||
    ((tasks.has("workspace:lint") ||
      tasks.has("workspace:repo-invariants") ||
      tasks.has("workspace:scripts-test")) &&
      !allDocsOnly);

  // Fail-safe: a non-empty diff must never skip every verification job.
  if (
    changed.length > 0 &&
    !workflowLint &&
    !docs &&
    !frontend &&
    !rustLint &&
    !rustTest
  ) {
    frontend = true;
  }

  // Clear base_sha when frontend runs without any directly affected target (and not via desktopBuild).
  const hasAffectedFrontendTarget = FRONTEND_CI_TARGETS.some((t) =>
    tasks.has(t),
  );
  const baseSha =
    frontend && !hasAffectedFrontendTarget && !desktopBuild
      ? ""
      : (resolvedBaseSha ?? "");

  return {
    baseSha,
    workflowLint,
    docs,
    frontend,
    desktopBuild,
    rustLint,
    rustTest,
  };
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const isFallback = process.argv.includes("--fallback");
  const taskIds = isFallback
    ? []
    : Object.keys(JSON.parse(fs.readFileSync(0, "utf8")).tasks ?? {});
  const plan = isFallback
    ? {
        baseSha: "",
        workflowLint: true,
        docs: true,
        frontend: true,
        desktopBuild: true,
        rustLint: true,
        rustTest: true,
      }
    : planCiJobs(
        taskIds,
        (process.env.CHANGED_FILES ?? "").split(/\r?\n/),
        process.env.RESOLVED_BASE_SHA ?? "",
      );
  const lines = [
    `base_sha=${plan.baseSha}`,
    `workflow_lint=${plan.workflowLint}`,
    `docs=${plan.docs}`,
    `frontend=${plan.frontend}`,
    `frontend_targets=${FRONTEND_CI_TARGETS.join(" ")}`,
    `desktop_build=${plan.desktopBuild}`,
    `rust_lint=${plan.rustLint}`,
    `rust_test=${plan.rustTest}`,
  ];
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  console.log("Affected moon tasks:", taskIds.sort());
  console.log("Planned CI jobs:", plan);
}
