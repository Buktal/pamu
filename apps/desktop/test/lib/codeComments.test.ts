/**
 * Unit tests for streaming-safe inline `::code-comment{...}` directive parsing,
 * Markdown code-span protection, safe workspace-relative path resolution, and
 * review target deduplication.
 */

import { describe, expect, test } from "bun:test";
import { WorkerPoolContext } from "@pierre/diffs/react";
import { WorkerPoolManager } from "@pierre/diffs/worker";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { CodeView } from "@/components/code-view";
import { extractAssistantTurnMarkdown } from "@/features/threads/submission/turnHistory";
import {
  buildTimelineRows,
  findTimelineMatches,
} from "@/features/threads/timeline/timelineModel";
import i18n from "@/i18n";
import {
  buildCodeReviewCommentTargets,
  extractAssistantCodeComments,
  MAX_COMMENT_CARDS,
  projectAssistantCodeComments,
  resolveWorkspaceRelativeCommentPath,
  stripCodeCommentPriorityPrefix,
} from "@/lib/code-comments";

describe("inline code comment directive parser and path resolver", () => {
  test("extracts structured comments and strips directive lines from visible Markdown", () => {
    const raw = [
      "Summary before comment.",
      '::code-comment{file="src/app.ts" start=10 end=14 priority=1 title="[P1] Guard null" body="Handle empty response safely."}',
      "Conclusion line.",
    ].join("\n");

    const extracted = extractAssistantCodeComments(raw);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]).toMatchObject({
      file: "src/app.ts",
      startLine: 10,
      endLine: 14,
      priority: 1,
      title: "[P1] Guard null",
      body: "Handle empty response safely.",
    });

    const projected = projectAssistantCodeComments(raw, { streaming: false });
    expect(projected.comments).toHaveLength(1);
    expect(projected.visibleText).toBe(
      "Summary before comment.\nConclusion line.",
    );
  });

  test("handles smart quotes, escaped quotes, and ignores directives inside fenced or inline code", () => {
    const raw = [
      "```md",
      '::code-comment{file="ignored/fenced.ts" title="No" body="Ignore"}',
      "```",
      'Inline `::code-comment{file="ignored/inline.ts" title="No" body="Ignore"}` example.',
      '::code-comment{file=“src/smart.ts” start=3 title="Use \\"strict\\" mode" body=“Avoid implicit coercions.”}',
    ].join("\n");

    const extracted = extractAssistantCodeComments(raw);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]?.file).toBe("src/smart.ts");
    expect(extracted[0]?.title).toBe('Use "strict" mode');
    expect(extracted[0]?.startLine).toBe(3);
    expect(extracted[0]?.endLine).toBe(3);
  });

  test("hides unclosed or partial trailing directive prefixes only while streaming", () => {
    const unclosed = 'Findings:\n::code-comment{file="src/a.ts" title="Draft"';
    const streamingUnclosed = projectAssistantCodeComments(unclosed, {
      streaming: true,
    });
    expect(streamingUnclosed.visibleText).toBe("Findings:\n");

    const partial = "Findings:\n::code-comm";
    const streamingPartial = projectAssistantCodeComments(partial, {
      streaming: true,
    });
    expect(streamingPartial.visibleText).toBe("Findings:\n");

    const proseColons = "Note: ratio 16:9 stays intact.";
    expect(
      projectAssistantCodeComments(proseColons, { streaming: true })
        .visibleText,
    ).toBe(proseColons);
  });

  test("resolves safe workspace-relative paths and rejects traversal or outside paths", () => {
    expect(
      resolveWorkspaceRelativeCommentPath("/repo/project", "src/app.ts"),
    ).toBe("src/app.ts");
    expect(
      resolveWorkspaceRelativeCommentPath(
        "/repo/project",
        "/repo/project/src/app.ts",
      ),
    ).toBe("src/app.ts");
    expect(
      resolveWorkspaceRelativeCommentPath("/repo/project", "../secret.ts"),
    ).toBeNull();
    expect(
      resolveWorkspaceRelativeCommentPath("/repo/project", "/other/file.ts"),
    ).toBeNull();
    expect(stripCodeCommentPriorityPrefix("[P1] Guard null", 1)).toBe(
      "Guard null",
    );

    const targets = buildCodeReviewCommentTargets(
      [
        '::code-comment{file="/repo/project/src/app.ts" start=5 end=7 priority=0 title="[P0] Crash risk" body="Check bounds."}',
        '::code-comment{file="src/app.ts" start=5 end=7 priority=0 title="Crash risk" body="Duplicate."}',
        '::code-comment{file="/outside/secret.ts" start=1 title="Leak" body="Should drop."}',
      ],
      "/repo/project",
    );
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({
      relativePath: "src/app.ts",
      startLine: 5,
      endLine: 7,
      priority: 0,
      title: "Crash risk",
    });

    // Leading-whitespace absolute path must be rejected instead of bypassing path validation.
    expect(
      buildCodeReviewCommentTargets(
        [
          '::code-comment{file=" /etc/passwd" start=1 priority=0 title="Leak" body="Must drop."}',
        ],
        null,
      ),
    ).toEqual([]);
  });

  test("caps review comment cards at MAX_COMMENT_CARDS (50) and strips directives from copy/search/raw-fallback", async () => {
    const manyDirectives = Array.from(
      { length: MAX_COMMENT_CARDS + 5 },
      (_, idx) =>
        `::code-comment{file="src/file-${idx}.ts" start=${idx + 1} priority=2 title="Issue ${idx}" body="Body ${idx}"}`,
    );
    expect(
      buildCodeReviewCommentTargets(
        manyDirectives.slice(0, MAX_COMMENT_CARDS),
        "/repo",
      ),
    ).toHaveLength(MAX_COMMENT_CARDS);
    expect(buildCodeReviewCommentTargets(manyDirectives, "/repo")).toHaveLength(
      MAX_COMMENT_CARDS,
    );

    const turn = {
      id: "t-comment-1",
      kind: "standard" as const,
      ordinal: 1,
      instanceId: "claude-default",
      provider: "claude",
      prompt: "Review",
      response:
        'Visible summary.\n::code-comment{file="src/a.ts" start=2 title="NeedleTitle" body="HiddenBody"}',
      status: "completed" as const,
      permissionMode: "read_only" as const,
      modelId: null,
      queue: null,
      checkpoint: null,
      attachments: [],
      references: [],
      skills: [],
      startedAt: 1000,
      completedAt: 2000,
      error: null,
      failure: null,
      items: [
        {
          kind: "assistant_text" as const,
          id: "txt-1",
          text: 'Visible summary.\n::code-comment{file="src/a.ts" start=2 title="NeedleTitle" body="HiddenBody"}',
          createdAt: 1000,
        },
      ],
    };
    expect(extractAssistantTurnMarkdown(turn)).toBe("Visible summary.");
    const rows = buildTimelineRows([turn], null);
    expect(findTimelineMatches(rows, "NeedleTitle")).toHaveLength(0);
    expect(findTimelineMatches(rows, "Visible summary")).toHaveLength(1);

    await i18n.changeLanguage("en-US");
    const coldPool = Object.assign(
      Object.create(WorkerPoolManager.prototype) as WorkerPoolManager,
      {
        isInitialized: () => false,
        isWorkingPool: () => true,
        initialize: async () => {},
      },
    );
    const fallbackHtml = renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          WorkerPoolContext.Provider,
          { value: coldPool },
          createElement(CodeView, {
            type: "file",
            path: "src/a.ts",
            content: "const x = 1;\n",
            reviewAnnotation: {
              id: "ann-1",
              lineNumber: 1,
              rangeLabel: "L1",
              title: "Check value",
              body: "Use strict check.",
              priority: 0,
              onDismiss: () => {},
            },
          }),
        ),
      ),
    );
    expect(fallbackHtml).toContain('data-testid="code-view-raw-fallback"');
    expect(fallbackHtml).toContain('data-code-review-annotation="ann-1"');
    expect(fallbackHtml).toContain('aria-label="Close"');
  });
});
