/**
 * Cross-file contract tests for GitHub Issue Forms (`bug_report.yml` fields,
 * triage labels, pre-fill query parameter sync, `.zip` upload accept list, Discussions routing)
 * and `.config/cliff.toml` presence.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  BUG_REPORT_DIAGNOSTICS_FIELD_ID,
  BUG_REPORT_ENVIRONMENT_FIELD_ID,
  buildBugReportUrl,
} from "@pamu/desktop/feedback-links";

import { REPO_ROOT, readRepoUtf8 } from "./support";

interface IssueFormField {
  type: string;
  id?: string;
  validations?: {
    required?: boolean;
    accept?: string;
  };
}

interface BugReportForm {
  title?: string;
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
  test("bug_report.yml stays minimal and synced with triage labels, pre-fill params, and .zip upload", () => {
    const form = Bun.YAML.parse(
      readRepoUtf8(".github", "ISSUE_TEMPLATE", "bug_report.yml"),
    ) as BugReportForm;

    expect(form.labels).toEqual(["bug", "needs-triage"]);
    expect(form.title).toBe("[Bug]: ");

    const interactiveFields = form.body.filter(
      (item) => item.type !== "markdown",
    );
    expect(interactiveFields.map((item) => item.id)).toEqual([
      "description",
      BUG_REPORT_ENVIRONMENT_FIELD_ID,
      BUG_REPORT_DIAGNOSTICS_FIELD_ID,
      "attachments",
    ]);

    const byId = new Map<string, IssueFormField>();
    for (const item of interactiveFields) {
      if (item.id) byId.set(item.id, item);
    }

    const description = byId.get("description");
    expect(description?.type).toBe("textarea");
    expect(description?.validations?.required).toBe(true);

    const environment = byId.get(BUG_REPORT_ENVIRONMENT_FIELD_ID);
    expect(environment?.type).toBe("input");
    expect(environment?.validations?.required).toBe(false);

    const diagnostics = byId.get(BUG_REPORT_DIAGNOSTICS_FIELD_ID);
    expect(diagnostics?.type).toBe("textarea");
    expect(diagnostics?.validations?.required).toBe(false);

    const attachments = byId.get("attachments");
    expect(attachments?.type).toBe("upload");
    expect(attachments?.validations?.required).toBe(false);
    expect(attachments?.validations?.accept).toContain(".zip");
    expect(attachments?.validations?.accept).toContain(".png");

    const sampleUrl = new URL(
      buildBugReportUrl({
        version: "0.1.0",
        platform: "windows",
        packagingKind: "nsis",
        errorId: "550e8400-e29b-41d4-a716-446655440000",
        title: "Test",
        threadContext: {
          providerKind: "claude",
          modelId: "claude-sonnet-4-6",
          permissionMode: "auto_edit",
          turnCount: 2,
          latestTurnStatus: "failed",
        },
      }),
    );
    expect(sampleUrl.searchParams.has("description")).toBe(false);
    expect(sampleUrl.searchParams.has(BUG_REPORT_DIAGNOSTICS_FIELD_ID)).toBe(
      true,
    );
    for (const key of sampleUrl.searchParams.keys()) {
      if (key === "template" || key === "title") continue;
      expect(byId.has(key)).toBe(true);
    }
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
