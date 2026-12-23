// Computes GitHub Actions CI job flags and exact target lists from Moon task tags.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface MoonTaskDescriptor {
  target: string;
  tags: readonly string[];
}

export interface CiJobPlan {
  automationLint: boolean;
  automationTargets: string[];
  docs: boolean;
  docsTargets: string[];
  frontend: boolean;
  frontendTargets: string[];
  desktopBuild: boolean;
  rustLint: boolean;
  rustLintTargets: string[];
  rustTest: boolean;
  rustTestTargets: string[];
  rustPlatform: boolean;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Extracts sorted `{ target, tags }` descriptors from `moon query tasks` JSON output.
export function parseMoonTasksPayload(payload: unknown): MoonTaskDescriptor[] {
  const root =
    isRecord(payload) && isRecord(payload.tasks) ? payload.tasks : {};
  const tasks: MoonTaskDescriptor[] = [];
  for (const [projectId, projectTasks] of Object.entries(root)) {
    if (!isRecord(projectTasks)) continue;
    for (const [taskId, taskConfig] of Object.entries(projectTasks)) {
      if (!isRecord(taskConfig)) continue;
      const rawTags = Array.isArray(taskConfig.tags) ? taskConfig.tags : [];
      const tags = rawTags.filter((t): t is string => typeof t === "string");
      tasks.push({ target: `${projectId}:${taskId}`, tags });
    }
  }
  return tasks.sort((a, b) => a.target.localeCompare(b.target));
}

// Returns true when a POSIX path belongs solely to documentation or release changelog config.
const isDocsOnlyFile = (filePath: string): boolean =>
  (filePath.startsWith("docs/") && filePath.endsWith(".md")) ||
  (!filePath.includes("/") && filePath.endsWith(".md")) ||
  filePath === ".config/cliff.toml";

const targetsWithTag = (
  tasks: readonly MoonTaskDescriptor[],
  tag: string,
): string[] => tasks.filter((t) => t.tags.includes(tag)).map((t) => t.target);

// Maps affected Moon tasks (with native tags) and changed files into exact CI job plans.
export function planCiJobs(
  affectedTasks: readonly MoonTaskDescriptor[],
  allTasks: readonly MoonTaskDescriptor[],
  changedFiles: readonly string[],
): CiJobPlan {
  const changed = changedFiles.map((line) => line.trim()).filter(Boolean);
  const allDocsOnly = changed.length > 0 && changed.every(isDocsOnlyFile);

  const automationTargets = targetsWithTag(affectedTasks, "ci-automation");
  const docsTargets = targetsWithTag(affectedTasks, "ci-docs");
  const rustLintTargets = targetsWithTag(affectedTasks, "ci-rust-lint");
  const rawRustTestTargets = targetsWithTag(affectedTasks, "ci-rust-test");
  // `workspace:rust-test` runs the full workspace nextest suite, which already executes
  // `pamu::ipc::tests::export_contracts`; omit redundant `-p pamu` compilation when both trigger.
  const rustTestTargets = rawRustTestTargets.includes("workspace:rust-test")
    ? rawRustTestTargets.filter(
        (target) => target !== "workspace:contracts-check",
      )
    : rawRustTestTargets;
  const rustPlatform =
    targetsWithTag(affectedTasks, "ci-rust-platform").length > 0;
  const desktopBuild =
    targetsWithTag(affectedTasks, "ci-desktop-build").length > 0;

  const affectedFrontend = affectedTasks.filter((t) =>
    t.tags.includes("ci-frontend"),
  );
  const hasCoreFrontend = affectedFrontend.some(
    (t) => !t.tags.includes("ci-docs-shared"),
  );
  let frontendTargets =
    hasCoreFrontend || (affectedFrontend.length > 0 && !allDocsOnly)
      ? affectedFrontend.map((t) => t.target)
      : [];

  const automationLint = automationTargets.length > 0;
  const docs = docsTargets.length > 0;
  const rustLint = rustLintTargets.length > 0;
  const rustTest = rustTestTargets.length > 0;
  let frontend = frontendTargets.length > 0;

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
    frontendTargets = targetsWithTag(allTasks, "ci-frontend");
  }

  return {
    automationLint,
    automationTargets,
    docs,
    docsTargets,
    frontend,
    frontendTargets,
    desktopBuild,
    rustLint,
    rustLintTargets,
    rustTest,
    rustTestTargets,
    rustPlatform,
  };
}

// Builds a full-scope fallback plan from all tagged Moon tasks when diff base is unavailable.
export function buildFallbackCiPlan(
  allTasks: readonly MoonTaskDescriptor[],
): CiJobPlan {
  const rawRustTestTargets = targetsWithTag(allTasks, "ci-rust-test");
  const rustTestTargets = rawRustTestTargets.includes("workspace:rust-test")
    ? rawRustTestTargets.filter(
        (target) => target !== "workspace:contracts-check",
      )
    : rawRustTestTargets;
  return {
    automationLint: true,
    automationTargets: targetsWithTag(allTasks, "ci-automation"),
    docs: true,
    docsTargets: targetsWithTag(allTasks, "ci-docs"),
    frontend: true,
    frontendTargets: targetsWithTag(allTasks, "ci-frontend"),
    desktopBuild: true,
    rustLint: true,
    rustLintTargets: targetsWithTag(allTasks, "ci-rust-lint"),
    rustTest: true,
    rustTestTargets,
    rustPlatform: true,
  };
}

function readAllTasksArg(argv: readonly string[]): MoonTaskDescriptor[] {
  const idx = argv.indexOf("--all");
  const filePath = idx >= 0 ? argv[idx + 1] : undefined;
  if (!filePath) {
    throw new Error("Missing required --all <moon-query-tasks.json> argument");
  }
  return parseMoonTasksPayload(JSON.parse(fs.readFileSync(filePath, "utf8")));
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === selfPath) {
  const args = process.argv.slice(2);
  const allTasks = readAllTasksArg(args);
  const isFallback = args.includes("--fallback");
  const affectedTasks = isFallback
    ? allTasks
    : parseMoonTasksPayload(JSON.parse(fs.readFileSync(0, "utf8")));
  const plan = isFallback
    ? buildFallbackCiPlan(allTasks)
    : planCiJobs(
        affectedTasks,
        allTasks,
        (process.env.CHANGED_FILES ?? "").split(/\r?\n/),
      );
  const lines = [
    `automation_lint=${plan.automationLint}`,
    `automation_targets=${plan.automationTargets.join(" ")}`,
    `docs=${plan.docs}`,
    `docs_targets=${plan.docsTargets.join(" ")}`,
    `frontend=${plan.frontend}`,
    `frontend_targets=${plan.frontendTargets.join(" ")}`,
    `desktop_build=${plan.desktopBuild}`,
    `rust_lint=${plan.rustLint}`,
    `rust_lint_targets=${plan.rustLintTargets.join(" ")}`,
    `rust_test=${plan.rustTest}`,
    `rust_test_targets=${plan.rustTestTargets.join(" ")}`,
    `rust_platform=${plan.rustPlatform}`,
  ];
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
  console.log(
    "Affected moon tasks:",
    affectedTasks.map((t) => t.target),
  );
  console.log("Planned CI jobs:", plan);
}
