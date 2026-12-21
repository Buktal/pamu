/**
 * Unit tests for GitHub Issue Forms configuration, structured release notes
 * generation, and release workflow alignment.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BUG_REPORT_AREAS } from "../../apps/desktop/ui/lib/feedbackLinks.ts";
import { REQUIRED_PLATFORMS } from "../release/build-update-manifest.mjs";
import {
  generateTestMinisignKeypair,
  signMinisignPayload,
  type TestMinisignKeypair,
} from "./minisign-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const ISSUE_TEMPLATE_DIR = join(REPO_ROOT, ".github", "ISSUE_TEMPLATE");

const tempDirs: string[] = [];

// Creates an isolated temporary directory cleaned up after each test.
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// Seeds a 4-platform updater artifact directory signed with a real Ed25519 minisign keypair.
function seedFourPlatformArtifacts(root: string): TestMinisignKeypair {
  const keypair = generateTestMinisignKeypair();
  const entries = {
    "windows-x86_64": {
      file: "Pamu_0.1.0_x64-setup.exe",
      payload: "win-installer",
    },
    "darwin-aarch64": {
      file: "Pamu_0.1.0_aarch64.app.tar.gz",
      payload: "mac-arm64",
    },
    "darwin-x86_64": {
      file: "Pamu_0.1.0_x64.app.tar.gz",
      payload: "mac-x64",
    },
    "linux-x86_64": {
      file: "Pamu_0.1.0_amd64.AppImage",
      payload: "linux-appimage",
    },
  };

  for (const [platform, info] of Object.entries(entries)) {
    const dir = join(root, platform);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, info.file), info.payload);
    const sha256 = createHash("sha256").update(info.payload).digest("hex");
    writeFileSync(
      join(dir, `${info.file}.sig`),
      `${signMinisignPayload(keypair, info.payload, info.file)}\n`,
      "utf8",
    );
    writeFileSync(join(dir, "SHA256SUMS"), `${sha256}  ${info.file}\n`, "utf8");
  }
  return keypair;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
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

const CLIFF_CONFIG_PATH = join(REPO_ROOT, "cliff.toml");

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

// Runs `git-cliff` against a synthetic repository using the repository's `cliff.toml`.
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

    const markdown = runGitCliff(repo, ["--current"]);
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
  });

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

    const markdown = runGitCliff(repo, ["--unreleased", "--tag", "v0.1.0"]);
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
  });

  test("handles maintenance-only and empty commit lists cleanly", () => {
    const maintenanceRepo = createSyntheticGitRepo([
      "chore: bump rust toolchain",
      "docs: fix typo",
    ]);
    const maintenanceOnly = runGitCliff(maintenanceRepo, [
      "--unreleased",
      "--tag",
      "v0.1.2",
    ]);
    const maintenanceSummary = maintenanceOnly.slice(
      0,
      maintenanceOnly.indexOf("<details>"),
    );
    expect(maintenanceSummary).toContain("**v0.1.2** · 2 changes");
    expect(maintenanceSummary).toContain("2 maintenance");

    runGit(maintenanceRepo, ["tag", "v0.1.2"]);
    const empty = runGitCliff(maintenanceRepo, [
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
  });

  test("CLI generates release-notes.md compatible with build-update-manifest.mjs for 0.1.0", () => {
    const root = makeTempDir("pamu-release-notes-cli-");
    const artifactsDir = join(root, "artifacts");
    const keypair = seedFourPlatformArtifacts(artifactsDir);
    const repo = createSyntheticGitRepo(["feat: add structured release notes"]);
    runGit(repo, [
      "tag",
      "-a",
      "v0.1.0",
      "-m",
      "Early Preview release highlights.\n\n- Built-in support for five Providers.",
    ]);

    const notesPath = join(root, "release-notes.md");
    const manifestPath = join(root, "latest.json");

    runGitCliff(repo, ["--current", "--output", notesPath]);
    expect(existsSync(notesPath)).toBe(true);

    const generatedNotes = readFileSync(notesPath, "utf8");
    expect(generatedNotes).toContain("**v0.1.0** · 1 change");
    expect(generatedNotes).toContain("Built-in support for five Providers.");
    expect(generatedNotes).toContain(
      "<details>\n<summary>Full changelog</summary>",
    );

    const manifestRun = spawnSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts", "release", "build-update-manifest.mjs"),
        "--version",
        "0.1.0",
        "--pub-date",
        "2026-11-28T00:00:00Z",
        "--base-url",
        "https://github.com/Buktal/pamu/releases/download/v0.1.0",
        "--artifacts-dir",
        artifactsDir,
        "--output",
        manifestPath,
        "--pubkey",
        keypair.tauriPubkey,
        "--notes-file",
        notesPath,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(manifestRun.status).toBe(0);

    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.notes).toBe(generatedNotes);
    expect(Object.keys(manifest.platforms)).toEqual([...REQUIRED_PLATFORMS]);
  });

  test("release.yml wires SHA-256-verified git-cliff with cliff.toml and removes build-release-notes.mjs", () => {
    expect(
      existsSync(
        join(REPO_ROOT, "scripts", "release", "build-release-notes.mjs"),
      ),
    ).toBe(false);
    expect(existsSync(CLIFF_CONFIG_PATH)).toBe(true);

    const releaseWorkflow = readFileSync(
      join(REPO_ROOT, ".github", "workflows", "release.yml"),
      "utf8",
    );
    expect(releaseWorkflow).not.toContain("build-release-notes.mjs");
    expect(releaseWorkflow).toContain("GIT_CLIFF_SHA256");
    expect(releaseWorkflow).toContain("sha256sum -c -");
    expect(releaseWorkflow).toContain("--config cliff.toml");
    expect(releaseWorkflow).toContain('--target "$RELEASE_COMMIT_SHA"');
    expect(releaseWorkflow).toContain('--title "Pamu $tag"');
    expect(releaseWorkflow).toContain("--notes-file release-notes.md");
    expect(releaseWorkflow).toMatch(
      /if \[\[ "\$\{version%%\+\*\}" == \*-\* \]\]; then/,
    );
    expect(releaseWorkflow).toContain("args+=(--prerelease)");
    expect(releaseWorkflow).toContain("APPLE_API_KEY_PATH");
    expect(releaseWorkflow).not.toMatch(/tag="\$\{\{\s*inputs\.tag\s*\}\}"/);
    expect(releaseWorkflow).not.toMatch(
      /tag="\$\{\{\s*github\.ref_name\s*\}\}"/,
    );
  });
});
