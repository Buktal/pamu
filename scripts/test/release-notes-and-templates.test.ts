/**
 * Unit tests for GitHub Issue Forms configuration, structured release notes
 * generation via `git-cliff` + `.config/cliff.toml`, and release workflow alignment.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUG_REPORT_AREAS } from "@pamu/desktop/feedback-links";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const ISSUE_TEMPLATE_DIR = join(REPO_ROOT, ".github", "ISSUE_TEMPLATE");
const CLIFF_CONFIG_PATH = join(REPO_ROOT, ".config", "cliff.toml");

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) {
      continue;
    }
    // Retry transient Windows EBUSY/EPERM locks left by exiting git-cliff subprocesses.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        rmSync(dir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
        break;
      } catch (error) {
        if (attempt === 4) {
          throw error;
        }
        Atomics.wait(sleepBuffer, 0, 0, 100 * (attempt + 1));
      }
    }
  }
});

interface IssueFormField {
  type: string;
  id?: string;
  attributes?: {
    label?: string;
    description?: string;
    placeholder?: string;
    value?: string;
    render?: string;
    options?: Array<string | { label: string; required?: boolean }>;
  };
  validations?: {
    required?: boolean;
    accept?: string;
  };
}

interface BugReportForm {
  name: string;
  description: string;
  title: string;
  labels: string[];
  body: IssueFormField[];
}

interface IssueTemplateConfig {
  blank_issues_enabled: boolean;
  contact_links: Array<{
    name: string;
    url: string;
    about: string;
  }>;
}

describe("GitHub Issue Templates", () => {
  test("bug_report.yml defines triage labels, Pamu areas, Error ID, and .zip diagnostic bundle upload", () => {
    const bugReportPath = join(ISSUE_TEMPLATE_DIR, "bug_report.yml");
    expect(existsSync(bugReportPath)).toBe(true);

    const form = Bun.YAML.parse(
      readFileSync(bugReportPath, "utf8"),
    ) as BugReportForm;

    expect(form.name).toBe("Bug report");
    expect(form.title).toBe("[Bug]: ");
    expect(form.labels).toEqual(["bug", "needs-triage"]);
    expect(Array.isArray(form.body)).toBe(true);

    const intro = form.body.find((item) => item.type === "markdown");
    expect(intro?.attributes?.value).toContain(
      "https://github.com/Buktal/pamu/discussions/categories/ideas",
    );
    expect(intro?.attributes?.value).toContain("诊断包");

    const byId = new Map<string, IssueFormField>();
    for (const item of form.body) {
      if (item.id) {
        byId.set(item.id, item);
      }
    }

    const checks = byId.get("checks");
    expect(checks?.type).toBe("checkboxes");
    expect(checks?.attributes?.options).toHaveLength(2);
    for (const opt of checks?.attributes?.options ?? []) {
      expect(typeof opt === "object" && opt.required === true).toBe(true);
    }

    const area = byId.get("area");
    expect(area?.type).toBe("dropdown");
    expect(area?.validations?.required).toBe(true);
    expect(area?.attributes?.options).toEqual([...BUG_REPORT_AREAS]);

    const errorId = byId.get("error_id");
    expect(errorId?.type).toBe("input");
    expect(errorId?.validations?.required).not.toBe(true);
    expect(errorId?.attributes?.label).toContain("Pamu 错误编号");
    expect(errorId?.attributes?.placeholder).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    for (const requiredTextareaId of ["steps", "expected", "actual"]) {
      const field = byId.get(requiredTextareaId);
      expect(field?.type).toBe("textarea");
      expect(field?.validations?.required).toBe(true);
    }
    expect(byId.get("steps")?.attributes?.placeholder).toContain(
      "Start a thread",
    );
    expect(byId.get("steps")?.attributes?.placeholder).not.toContain(
      "conversation",
    );
    expect(byId.get("expected")?.attributes?.placeholder).toContain(
      "thread view",
    );
    expect(byId.get("expected")?.attributes?.placeholder).not.toContain(
      "conversation",
    );

    const impact = byId.get("impact");
    expect(impact?.type).toBe("dropdown");
    expect(impact?.validations?.required).toBe(true);
    expect(impact?.attributes?.options).toEqual([
      "Blocks work completely",
      "Major degradation or frequent failure",
      "Minor bug or occasional failure",
      "Cosmetic issue",
    ]);

    const version = byId.get("version");
    expect(version?.type).toBe("input");
    expect(version?.attributes?.placeholder).toContain("0.1.0");

    const environment = byId.get("environment");
    expect(environment?.type).toBe("input");
    expect(environment?.attributes?.description).toContain("NSIS");
    expect(environment?.attributes?.description).toContain("DMG");
    expect(environment?.attributes?.description).toContain("AppImage");

    const logs = byId.get("logs");
    expect(logs?.type).toBe("textarea");
    expect(logs?.attributes?.render).toBe("shell");
    expect(logs?.attributes?.description?.toLowerCase()).toContain("redact");

    const attachments = byId.get("attachments");
    expect(attachments?.type).toBe("upload");
    expect(attachments?.validations?.required).toBe(false);
    expect(attachments?.validations?.accept).toBe(
      ".png,.jpg,.jpeg,.gif,.webp,.svg,.mp4,.mov,.webm,.log,.txt,.json,.zip",
    );
    expect(attachments?.attributes?.description).toContain(".zip");

    const workaround = byId.get("workaround");
    expect(workaround?.type).toBe("textarea");
  });

  test("config.yml disables blank issues and routes feature ideas to GitHub Discussions", () => {
    const configPath = join(ISSUE_TEMPLATE_DIR, "config.yml");
    expect(existsSync(configPath)).toBe(true);

    const config = Bun.YAML.parse(
      readFileSync(configPath, "utf8"),
    ) as IssueTemplateConfig;

    expect(config.blank_issues_enabled).toBe(false);
    expect(config.contact_links).toHaveLength(1);
    expect(config.contact_links[0]).toEqual({
      name: "Feature request",
      url: "https://github.com/Buktal/pamu/discussions/categories/ideas",
      about: "Suggest an improvement or new capability in Discussions.",
    });
  });
});

// Runs git inside a temporary test repository with deterministic author/committer identity.
function runGit(repoDir: string, args: string[]): string {
  const result = spawnSync("git", args, {
    cwd: repoDir,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Pamu Test",
      GIT_AUTHOR_EMAIL: "test@pamu.local",
      GIT_COMMITTER_NAME: "Pamu Test",
      GIT_COMMITTER_EMAIL: "test@pamu.local",
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (exit ${result.status}): ${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

// Initializes a temporary Git repository and commits the given subjects in chronological order.
function createSyntheticGitRepo(subjects: string[]): string {
  const dir = makeTempDir("pamu-git-cliff-repo-");
  runGit(dir, ["init", "-b", "main"]);
  for (const subject of subjects) {
    runGit(dir, ["commit", "--allow-empty", "-m", subject]);
  }
  return dir;
}

// Escapes regex metacharacters identically to release.yml's tag-pattern builder.
const GENERATE_RELEASE_NOTES_SCRIPT = join(
  REPO_ROOT,
  "scripts",
  "release",
  "generate-release-notes.mjs",
);

// Runs `git-cliff` directly for low-level `cliff.toml` template edge cases (such as an empty range).
function runGitCliff(repoDir: string, extraArgs: string[]): string {
  const result = spawnSync(
    "git-cliff",
    ["--config", CLIFF_CONFIG_PATH, "--repository", repoDir, ...extraArgs],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `git-cliff failed (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

// Invokes the real `scripts/release/generate-release-notes.mjs` CLI shared with `release.yml`.
function runReleaseNotesForTag(repoDir: string, tag: string): string {
  const result = spawnSync(
    process.execPath,
    [GENERATE_RELEASE_NOTES_SCRIPT, "--repo", repoDir, "--tag", tag],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `generate-release-notes.mjs failed (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }
  return result.stdout;
}

describe("cliff.toml (git-cliff release notes)", () => {
  test("uses cleaned annotated tag notes above <details> and strips PGP signatures", () => {
    const repo = createSyntheticGitRepo(["feat: bootstrap desktop"]);
    runGit(repo, ["tag", "v0.1.0"]);
    runGit(repo, [
      "commit",
      "--allow-empty",
      "-m",
      "feat(updater): verify minisign signatures",
    ]);
    runGit(repo, [
      "commit",
      "--allow-empty",
      "-m",
      "fix(desktop): prevent stuck turn spinner",
    ]);
    const rawTagNotes = [
      "- Added three-platform installers and Ed25519 auto-updates.",
      "- Added offline redacted diagnostic bundle export.",
      "",
      "-----BEGIN PGP SIGNATURE-----",
      "iQIzBAABCAAdFiEEexampleSignaturePayload",
      "-----END PGP SIGNATURE-----",
    ].join("\n");
    runGit(repo, ["tag", "-a", "v0.1.1", "-m", rawTagNotes]);

    const markdown = runReleaseNotesForTag(repo, "v0.1.1");
    const detailsIndex = markdown.indexOf("<details>");
    expect(detailsIndex).toBeGreaterThan(0);

    const summarySection = markdown.slice(0, detailsIndex);
    const foldedSection = markdown.slice(detailsIndex);

    expect(summarySection).toContain("**v0.1.1** · 2 changes");
    expect(summarySection).toContain(
      "- Added three-platform installers and Ed25519 auto-updates.",
    );
    expect(summarySection).toContain(
      "- Added offline redacted diagnostic bundle export.",
    );
    expect(summarySection).not.toContain("BEGIN PGP SIGNATURE");

    expect(foldedSection).toContain(
      "<details>\n<summary>Full changelog</summary>",
    );
    expect(foldedSection).toMatch(
      /- feat\(updater\): verify minisign signatures \([0-9a-f]{7}\)/,
    );
    expect(foldedSection).toMatch(
      /- fix\(desktop\): prevent stuck turn spinner \([0-9a-f]{7}\)/,
    );
    expect(foldedSection).toContain(
      "https://github.com/Buktal/pamu/compare/v0.1.0...v0.1.1",
    );
    expect(foldedSection).toContain(
      "[Install & Troubleshooting Guide](https://github.com/Buktal/pamu/blob/main/docs/user/guide.md) · [Report a Bug](https://github.com/Buktal/pamu/issues/new?template=bug_report.yml)",
    );
  }, 20_000);

  test("excludes non-conventional prefix lookalikes from highlights while including breaking conventional commits", () => {
    const repo = createSyntheticGitRepo([
      "fixed typo",
      "feature docs",
      "performance notes",
      "feat!: drop legacy workspace schema",
      "fix(core)!: enforce strict boundary validation",
      "perf(files): cache directory index lookups",
    ]);

    const markdown = runReleaseNotesForTag(repo, "v0.2.0");
    const detailsIndex = markdown.indexOf("<details>");
    expect(detailsIndex).toBeGreaterThan(0);

    const summarySection = markdown.slice(0, detailsIndex);
    const foldedSection = markdown.slice(detailsIndex);

    expect(summarySection).toContain("**v0.2.0** · 6 changes");
    expect(summarySection).not.toContain("fixed typo");
    expect(summarySection).not.toContain("Fixed typo");
    expect(summarySection).not.toContain("feature docs");
    expect(summarySection).not.toContain("Feature docs");
    expect(summarySection).not.toContain("performance notes");
    expect(summarySection).not.toContain("Performance notes");

    expect(summarySection).toContain(
      "- **Feature:** Drop legacy workspace schema",
    );
    expect(summarySection).toContain(
      "- **Core:** Enforce strict boundary validation",
    );
    expect(summarySection).toContain(
      "- **Files:** Cache directory index lookups",
    );

    // Raw full changelog under <details> preserves every commit including unconventional ones.
    expect(foldedSection).toMatch(/- fixed typo \([0-9a-f]{7}\)/);
    expect(foldedSection).toMatch(/- feature docs \([0-9a-f]{7}\)/);
    expect(foldedSection).toMatch(/- performance notes \([0-9a-f]{7}\)/);
    expect(foldedSection).toMatch(
      /- feat!: drop legacy workspace schema \([0-9a-f]{7}\)/,
    );
    expect(foldedSection).toMatch(
      /- fix\(core\)!: enforce strict boundary validation \([0-9a-f]{7}\)/,
    );
  }, 20_000);

  test("handles dual tags on HEAD (v0.2.0-rc.1 + v0.2.0) for both PGP-signed annotated and lightweight tags", () => {
    // Case 1: annotated PGP-signed v0.2.0 sharing HEAD with v0.2.0-rc.1.
    const annotatedRepo = createSyntheticGitRepo(["feat: initial baseline"]);
    runGit(annotatedRepo, ["tag", "v0.1.0"]);
    runGit(annotatedRepo, [
      "commit",
      "--allow-empty",
      "-m",
      "feat(updater): harden signature verification",
    ]);
    runGit(annotatedRepo, [
      "tag",
      "-a",
      "v0.2.0-rc.1",
      "-m",
      "- Release candidate notes.",
    ]);
    runGit(annotatedRepo, [
      "tag",
      "-a",
      "v0.2.0",
      "-m",
      [
        "- Hardened release signature verification.",
        "",
        "-----BEGIN PGP SIGNATURE-----",
        "iQIzBAABCAAdFiEEexampleDualTagSignature",
        "-----END PGP SIGNATURE-----",
      ].join("\n"),
    ]);

    const annotatedMd = runReleaseNotesForTag(annotatedRepo, "v0.2.0");
    const annotatedSummary = annotatedMd.slice(
      0,
      annotatedMd.indexOf("<details>"),
    );
    expect(annotatedSummary).toContain("**v0.2.0** · 1 change");
    expect(annotatedSummary).toContain(
      "- Hardened release signature verification.",
    );
    expect(annotatedSummary).not.toContain("Release candidate notes.");
    expect(annotatedSummary).not.toContain("BEGIN PGP SIGNATURE");
    expect(annotatedMd).toContain(
      "https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.0",
    );

    // Case 2: lightweight v0.2.0 sharing HEAD with annotated v0.2.0-rc.1.
    const lightweightRepo = createSyntheticGitRepo(["feat: initial baseline"]);
    runGit(lightweightRepo, ["tag", "v0.1.0"]);
    runGit(lightweightRepo, [
      "commit",
      "--allow-empty",
      "-m",
      "fix(runtime): preserve write lease ordering",
    ]);
    runGit(lightweightRepo, [
      "tag",
      "-a",
      "v0.2.0-rc.1",
      "-m",
      "- Release candidate notes.",
    ]);
    runGit(lightweightRepo, ["tag", "v0.2.0"]);

    const lightweightMd = runReleaseNotesForTag(lightweightRepo, "v0.2.0");
    const lightweightSummary = lightweightMd.slice(
      0,
      lightweightMd.indexOf("<details>"),
    );
    expect(lightweightSummary).toContain("**v0.2.0** · 1 change");
    expect(lightweightSummary).toContain(
      "- **Runtime:** Preserve write lease ordering",
    );
    expect(lightweightSummary).not.toContain("Release candidate notes.");
    expect(lightweightMd).toContain(
      "https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.0",
    );

    // Case 3: unreleased draft v0.2.0 on a commit already tagged v0.2.0-rc.1 must still exclude
    // same-commit tags so it compares against v0.1.0 instead of emitting an empty changelog.
    const draftRepo = createSyntheticGitRepo(["feat: initial baseline"]);
    runGit(draftRepo, ["tag", "v0.1.0"]);
    runGit(draftRepo, [
      "commit",
      "--allow-empty",
      "-m",
      "fix(updater): verify prehashed minisign signatures",
    ]);
    runGit(draftRepo, [
      "tag",
      "-a",
      "v0.2.0-rc.1",
      "-m",
      "- Release candidate notes.",
    ]);

    const draftMd = runReleaseNotesForTag(draftRepo, "v0.2.0");
    const draftSummary = draftMd.slice(0, draftMd.indexOf("<details>"));
    expect(draftSummary).toContain("**v0.2.0** · 1 change");
    expect(draftSummary).toContain(
      "- **Updater:** Verify prehashed minisign signatures",
    );
    expect(draftMd).toContain(
      "https://github.com/Buktal/pamu/compare/v0.1.0...v0.2.0",
    );
  }, 20_000);

  test("derives concise conventional-commit highlights capped at 7 bullets above <details> with full list folded", () => {
    const repo = createSyntheticGitRepo([
      "chore: update lockfile",
      "docs: refresh install guide",
      "feat(desktop): add help dropdown menu",
      "feat(updater): support delta progress bar",
      "feat(providers): detect OpenCode binary on Windows",
      "feat(terminal): persist pane layout per workspace",
      "feat(git): show staged hunk counts",
      "fix(runtime): recover orphaned write lease on crash",
      "fix(chat): keep scroll position when streaming",
      "fix(acp): handle empty tool output cleanly",
      "perf(files): cache directory index lookups",
    ]);

    const markdown = runReleaseNotesForTag(repo, "v0.1.0");
    const detailsIndex = markdown.indexOf("<details>");
    expect(detailsIndex).toBeGreaterThan(0);

    const summarySection = markdown.slice(0, detailsIndex);
    const foldedSection = markdown.slice(detailsIndex);

    expect(summarySection).toContain("**v0.1.0** · 11 changes");
    const bulletLines = summarySection
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(bulletLines).toHaveLength(7);
    expect(summarySection).toContain("Add help dropdown menu");
    expect(summarySection).toContain("Show staged hunk counts");
    expect(summarySection).not.toContain("update lockfile");
    expect(summarySection).toContain("Plus 2 more");

    expect(foldedSection).toMatch(/- chore: update lockfile \([0-9a-f]{7}\)/);
    expect(foldedSection).toMatch(
      /- docs: refresh install guide \([0-9a-f]{7}\)/,
    );
    expect(foldedSection).toMatch(
      /- perf\(files\): cache directory index lookups \([0-9a-f]{7}\)/,
    );
  }, 20_000);

  test("handles maintenance-only and empty commit lists cleanly", () => {
    const maintenanceRepo = createSyntheticGitRepo([
      "chore: bump rust toolchain",
      "docs: fix typo",
    ]);
    const maintenanceOnly = runReleaseNotesForTag(maintenanceRepo, "v0.1.2");
    const maintenanceSummary = maintenanceOnly.slice(
      0,
      maintenanceOnly.indexOf("<details>"),
    );
    expect(maintenanceSummary).toContain("**v0.1.2** · 2 changes");
    expect(maintenanceSummary).toContain("2 maintenance");

    runGit(maintenanceRepo, ["tag", "v0.1.2"]);
    const empty = runGitCliff(maintenanceRepo, [
      "--tag-pattern",
      "^v0\\.1\\.2$",
      "--unreleased",
      "--tag",
      "v0.1.3",
    ]);
    const emptySummary = empty.slice(0, empty.indexOf("<details>"));
    expect(emptySummary).toContain("**v0.1.3**");
    expect(emptySummary).toContain("Pamu v0.1.3");
    expect(empty).toContain("<details>\n<summary>Full changelog</summary>");
    expect(empty).toContain(
      "_No commit entries were recorded for this release._",
    );
    expect(empty).toContain(
      "https://github.com/Buktal/pamu/compare/v0.1.2...v0.1.3",
    );
    expect(empty).toContain(
      "[Install & Troubleshooting Guide](https://github.com/Buktal/pamu/blob/main/docs/user/guide.md)",
    );
  }, 20_000);

  test("release.yml and install-git-cliff action wire SHA-256-verified git-cliff with tag-pattern isolation", () => {
    expect(
      existsSync(
        join(REPO_ROOT, "scripts", "release", "build-release-notes.mjs"),
      ),
    ).toBe(false);
    expect(existsSync(CLIFF_CONFIG_PATH)).toBe(true);
    expect(existsSync(GENERATE_RELEASE_NOTES_SCRIPT)).toBe(true);

    const installActionPath = join(
      REPO_ROOT,
      ".github",
      "actions",
      "install-git-cliff",
      "action.yml",
    );
    expect(existsSync(installActionPath)).toBe(true);
    const installAction = readFileSync(installActionPath, "utf8");
    expect(installAction).toContain("GIT_CLIFF_SHA256");
    expect(installAction).toContain("sha256sum -c -");

    const releaseWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    const publishScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "ci", "publish-release.sh"),
      "utf8",
    );
    const macBuildScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "ci", "build-macos-release.sh"),
      "utf8",
    );
    expect(releaseWorkflow).not.toContain("build-release-notes.mjs");
    expect(releaseWorkflow).toContain(
      "uses: ./.github/actions/install-git-cliff",
    );
    expect(releaseWorkflow).toContain(
      "bash scripts/release/ci/publish-release.sh prepare",
    );
    expect(releaseWorkflow).toContain(
      "bash scripts/release/ci/publish-release.sh publish",
    );
    expect(publishScript).toContain(
      "node scripts/release/generate-release-notes.mjs",
    );
    const notesGenerator = readFileSync(GENERATE_RELEASE_NOTES_SCRIPT, "utf8");
    expect(notesGenerator).toContain("--config");
    expect(notesGenerator).toContain("--tag-pattern");
    expect(notesGenerator).not.toContain("--current");
    expect(releaseWorkflow).not.toContain("--current");
    expect(publishScript).not.toContain("--current");
    expect(publishScript).toContain("RELEASE_COMMIT_SHA");
    expect(publishScript).toContain('--target "$commit_sha"');
    expect(publishScript).toContain('--title "Pamu $tag"');
    expect(publishScript).toContain("--notes-file release-notes.md");
    expect(publishScript).toMatch(
      /if \[\[ "\$\{version%%\+\*\}" == \*-\* \]\]; then/,
    );
    expect(publishScript).toContain("args+=(--prerelease)");
    expect(macBuildScript).toContain("APPLE_API_KEY_PATH");
    expect(releaseWorkflow).not.toMatch(/tag="\$\{\{\s*inputs\.tag\s*\}\}"/);
    expect(releaseWorkflow).not.toMatch(
      /tag="\$\{\{\s*github\.ref_name\s*\}\}"/,
    );
  });
});
