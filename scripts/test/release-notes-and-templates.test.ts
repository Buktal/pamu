/**
 * Unit tests for GitHub Issue Forms configuration and release workflow/xtask changelog wiring.
 * Low-level `git-cliff` and `generate-release-notes` tests live in `xtask/src/tests.rs`.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { BUG_REPORT_AREAS } from "@pamu/desktop/feedback-links";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const ISSUE_TEMPLATE_DIR = join(REPO_ROOT, ".github", "ISSUE_TEMPLATE");
const CLIFF_CONFIG_PATH = join(REPO_ROOT, ".config", "cliff.toml");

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

describe("cliff.toml release notes wiring", () => {
  test("release.yml and publish-release.sh invoke xtask generate-release-notes with SHA-256-verified git-cliff", () => {
    expect(
      existsSync(
        join(REPO_ROOT, "scripts", "release", "build-release-notes.mjs"),
      ),
    ).toBe(false);
    expect(
      existsSync(
        join(REPO_ROOT, "scripts", "release", "generate-release-notes.mjs"),
      ),
    ).toBe(false);
    expect(existsSync(CLIFF_CONFIG_PATH)).toBe(true);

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
      join(REPO_ROOT, "scripts", "release", "publish-release.sh"),
      "utf8",
    );
    const macBuildScript = readFileSync(
      join(REPO_ROOT, "scripts", "release", "build-macos-release.sh"),
      "utf8",
    );
    const rustNotesGenerator = readFileSync(
      join(REPO_ROOT, "xtask", "src", "release_notes.rs"),
      "utf8",
    );
    expect(releaseWorkflow).not.toContain("build-release-notes.mjs");
    expect(releaseWorkflow).not.toContain("generate-release-notes.mjs");
    expect(releaseWorkflow).toContain(
      "uses: ./.github/actions/install-git-cliff",
    );
    expect(releaseWorkflow).toContain(
      "bash scripts/release/publish-release.sh prepare",
    );
    expect(releaseWorkflow).toContain(
      "bash scripts/release/publish-release.sh publish",
    );
    expect(publishScript).toContain("PAMU_XTASK_BIN");
    expect(publishScript).toContain('"$xtask_bin" generate-release-notes');
    expect(publishScript).not.toContain("node scripts/release/");
    expect(rustNotesGenerator).toContain("--config");
    expect(rustNotesGenerator).toContain("--tag-pattern");
    expect(rustNotesGenerator).not.toContain('"--current"');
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
