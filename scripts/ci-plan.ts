// Computes GitHub Actions CI job flags from Moon's affected-task graph and changed file list.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CiJobPlan {
  baseSha: string;
  automationLint: boolean;
  docs: boolean;
  frontend: boolean;
  desktopBuild: boolean;
  rustLint: boolean;
  rustTest: boolean;
}

export const FRONTEND_CI_TARGETS: readonly string[] = [
  "workspace:lint",
  "workspace:ast-grep-test",
  "workspace:ast-grep-scan",
  "workspace:depcruise",
  "workspace:knip",
  "workspace:docs-links",
  "workspace:js-audit",
  "workspace:repo-invariants",
  "workspace:check-ipc-coverage",
  "claude-bridge:build",
  "workspace:typecheck",
  "claude-bridge:test",
  "desktop:test",
  "workspace:scripts-test",
];

const CORE_FRONTEND_TASKS: readonly string[] = [
  "workspace:ast-grep-test",
  "workspace:ast-grep-scan",
  "workspace:ast-grep",
  "workspace:depcruise",
  "workspace:knip",
  "workspace:js-audit",
  "workspace:check-ipc-coverage",
  "workspace:typecheck",
  "claude-bridge:build",
  "claude-bridge:test",
  "desktop:typecheck",
  "desktop:build",
  "desktop:test",
];

const RUST_LINT_TASKS: readonly string[] = [
  "workspace:rust-fmt",
  "workspace:cargo-deny",
  "workspace:cargo-shear",
  "workspace:rust-deps",
  "workspace:rust-check-prod",
  "workspace:rust-clippy",
];

const RUST_TEST_TASKS: readonly string[] = [
  "workspace:rust-test",
  "workspace:contracts-check",
];
const AUTOMATION_LINT_TASKS: readonly string[] = [
  "workspace:actionlint",
  "workspace:zizmor",
  "workspace:shellcheck",
  "workspace:pwsh-lint",
  "workspace:automation-lint-test",
  "workspace:automation-lint",
];
const DOCS_TASKS: readonly string[] = [
  "workspace:docs-test",
  "workspace:docs-links",
  "workspace:repo-invariants-docs",
];

// Returns true when a POSIX path belongs solely to documentation or release changelog config.
const isDocsOnlyFile = (filePath: string): boolean =>
  filePath.startsWith("docs/") ||
  filePath.endsWith(".md") ||
  filePath === ".config/cliff.toml";

// Maps Moon affected task IDs and changed files to CI job flags with fail-safe base_sha clearing.
export function planCiJobs(
  affectedTaskIds: readonly string[],
  changedFiles: readonly string[],
  resolvedBaseSha: string | undefined,
): CiJobPlan {
  const tasks = new Set(affectedTaskIds);
  const changed = changedFiles.map((line) => line.trim()).filter(Boolean);
  const hasAny = (list: readonly string[]): boolean =>
    list.some((task) => tasks.has(task));
  const allDocsOnly = changed.length > 0 && changed.every(isDocsOnlyFile);

  const automationLint = hasAny(AUTOMATION_LINT_TASKS);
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
    !automationLint &&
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
    automationLint,
    docs,
    frontend,
    desktopBuild,
    rustLint,
    rustTest,
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const isFallback = process.argv.includes("--fallback");
  const rawParsed: unknown = isFallback
    ? null
    : JSON.parse(fs.readFileSync(0, "utf8"));
  const tasksField = isRecord(rawParsed) ? rawParsed.tasks : undefined;
  const taskIds = isRecord(tasksField) ? Object.keys(tasksField) : [];
  const plan: CiJobPlan = isFallback
    ? {
        baseSha: "",
        automationLint: true,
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
    `automation_lint=${plan.automationLint}`,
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
