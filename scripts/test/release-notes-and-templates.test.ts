/**
 * Cross-file contract tests for GitHub Issue Forms (`BUG_REPORT_AREAS`, triage labels,
 * UUIDv4 Error ID placeholder, `.zip` upload accept list, Discussions routing) and
 * `.config/cliff.toml` presence.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { BUG_REPORT_AREAS } from "@pamu/desktop/feedback-links";

import { REPO_ROOT, readRepoUtf8 } from "./support";

interface IssueFormField {
  type: string;
  id?: string;
  attributes?: {
    placeholder?: string;
    options?: Array<string | { label: string; required?: boolean }>;
  };
  validations?: {
    required?: boolean;
    accept?: string;
  };
}

interface BugReportForm {
  labels: string[];
  body: IssueFormField[];
}

interface IssueTemplateConfig {
  blank_issues_enabled: boolean;
  contact_links: Array<{
    url: string;
  }>;
}

describe("GitHub Issue Templates", () => {
  test("bug_report.yml stays synced with BUG_REPORT_AREAS, triage labels, Error ID, and .zip upload", () => {
    const form = Bun.YAML.parse(
      readRepoUtf8(".github", "ISSUE_TEMPLATE", "bug_report.yml"),
    ) as BugReportForm;

    expect(form.labels).toEqual(["bug", "needs-triage"]);

    const byId = new Map<string, IssueFormField>();
    for (const item of form.body) {
      if (item.id) byId.set(item.id, item);
    }

    const area = byId.get("area");
    expect(area?.type).toBe("dropdown");
    expect(area?.validations?.required).toBe(true);
    expect(area?.attributes?.options).toEqual([...BUG_REPORT_AREAS]);

    const errorId = byId.get("error_id");
    expect(errorId?.type).toBe("input");
    expect(errorId?.validations?.required).not.toBe(true);
    expect(errorId?.attributes?.placeholder).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    const attachments = byId.get("attachments");
    expect(attachments?.type).toBe("upload");
    expect(attachments?.validations?.required).toBe(false);
    expect(attachments?.validations?.accept).toContain(".zip");
  });

  test("config.yml disables blank issues and routes feature ideas to GitHub Discussions", () => {
    const config = Bun.YAML.parse(
      readRepoUtf8(".github", "ISSUE_TEMPLATE", "config.yml"),
    ) as IssueTemplateConfig;

    expect(config.blank_issues_enabled).toBe(false);
    expect(config.contact_links).toHaveLength(1);
    expect(config.contact_links[0]?.url).toBe(
      "https://github.com/Buktal/pamu/discussions/categories/ideas",
    );
  });
});

describe("cliff.toml config", () => {
  test(".config/cliff.toml exists", () => {
    expect(existsSync(join(REPO_ROOT, ".config", "cliff.toml"))).toBe(true);
  });
});
