/**
 * Component and store-routing tests for workspace Markdown links, inline-code file chips,
 * GFM callout alerts, code-fence titles, clickable `@` reference chips, and tool-row targets.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import "@/i18n";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import {
  MarkdownContent,
  MarkdownWorkspaceContext,
  type MarkdownWorkspaceContextValue,
  openWorkspaceLinkTarget,
  WorkspaceReferenceChip,
} from "@/components/markdown/index";
import {
  getWorkspaceLinkResolutionCacheSize,
  MAX_LINK_RESOLUTION_CACHE,
  resolveWorkspaceLinkEntry,
} from "@/components/markdown/links";
import {
  getWorkspaceImageCacheSize,
  loadWorkspaceMarkdownImageDataUrl,
  MAX_WORKSPACE_IMAGE_CACHE,
} from "@/components/markdown/MarkdownExternalImageCard";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resolveToolPrimaryWorkspaceTarget } from "@/features/threads/turn/tool-detail";
import type { ToolCallTurnItem } from "@/features/threads/turn/turnWorkModel";
import { useLayoutStore, useWorkbenchSyncStore } from "@/state";

const WORKSPACE_CTX: MarkdownWorkspaceContextValue = {
  workspaceId: "ws-1",
  worktreePath: null,
  rootKey: "ws-1::main",
  executionPath: "C:\\workspace\\pamu",
  isGitRepo: true,
};

function renderMarkdown(
  content: string,
  ctx: MarkdownWorkspaceContextValue | null,
): string {
  return renderToStaticMarkup(
    createElement(
      TooltipProvider,
      null,
      createElement(
        MarkdownWorkspaceContext.Provider,
        { value: ctx },
        createElement(MarkdownContent, { content }),
      ),
    ),
  );
}

describe("Markdown workspace links, inline-code chips, alerts, and fence titles", () => {
  beforeEach(() => {
    resetAppStateForTests();
  });

  afterEach(() => {
    resetAppStateForTests();
  });

  test("renders workspace file links and inline-code paths when bound to an execution root", () => {
    const html = renderMarkdown(
      [
        "See [App.tsx](apps/desktop/ui/App.tsx#L12-L20) and `core/runtime/src/lib.rs:88`.",
        "",
        "Nested [`apps/desktop/ui/App.tsx`](apps/desktop/ui/App.tsx).",
        "",
        "Jump to [概览](#概览).",
      ].join("\n"),
      WORKSPACE_CTX,
    );

    expect(html).toContain('data-markdown-file-link=""');
    expect(html).toContain('data-workspace-ref="apps/desktop/ui/App.tsx"');
    expect(html).toContain('data-markdown-inline-file-link=""');
    expect(html).toContain('data-workspace-ref="core/runtime/src/lib.rs"');
    expect(html).toContain('data-markdown-heading-link=""');
    // Inline code nested inside any Markdown link (file, external, heading) must stay plain <code>.
    const nestedMatches =
      html.match(/data-markdown-inline-file-link=""/g) ?? [];
    expect(nestedMatches.length).toBe(1);

    const extraNested = renderMarkdown(
      "External [`src/a.ts`](https://example.com) and Heading [`src/b.ts`](#overview).",
      WORKSPACE_CTX,
    );
    expect(extraNested).not.toContain('data-markdown-inline-file-link=""');
  });

  test("degrades workspace links and local images safely when no execution root is bound", () => {
    const html = renderMarkdown(
      "Link [App.tsx](apps/desktop/ui/App.tsx) and `core/runtime/src/lib.rs:88` and ![arch](./docs/arch.png)",
      null,
    );

    expect(html).toContain('data-markdown-blocked-link=""');
    expect(html).not.toContain('data-markdown-file-link=""');
    expect(html).not.toContain('data-markdown-inline-file-link=""');
    expect(html).toContain('data-markdown-blocked-image=""');
  });

  test("renders GFM alerts semantically without leaking literal [!KIND] markers", () => {
    const html = renderMarkdown(
      [
        "> [!NOTE]",
        "> First detail line.",
        "",
        "> [!WARNING] Watch out for drift.",
      ].join("\n"),
      WORKSPACE_CTX,
    );

    expect(html).toContain('data-gfm-alert="note"');
    expect(html).toContain("First detail line.");
    expect(html).toContain('data-gfm-alert="warning"');
    expect(html).toContain("Watch out for drift.");
    expect(html).not.toContain("[!NOTE]");
    expect(html).not.toContain("[!WARNING]");
  });

  test("forwards code-fence title metadata into a clickable header file link", () => {
    const html = renderMarkdown(
      '```ts title="apps/desktop/ui/App.tsx"\nexport const x = 1;\n```',
      WORKSPACE_CTX,
    );

    expect(html).toContain('data-testid="code-block-title-link"');
    expect(html).toContain("apps/desktop/ui/App.tsx");

    const proseTitleHtml = renderMarkdown(
      '```ts title="Before Refactor"\nexport const x = 1;\n```',
      WORKSPACE_CTX,
    );
    expect(proseTitleHtml).not.toContain('data-testid="code-block-title-link"');
    expect(proseTitleHtml).toContain("Before Refactor");
  });

  test("routes workspace link opens to Files preview, directory reveal, and Changes diff", async () => {
    const routeCtx: MarkdownWorkspaceContextValue = {
      ...WORKSPACE_CTX,
      rootKey: "ws-route::main",
    };
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) =>
          references.map((ref) => ({
            relativePath: ref.relativePath,
            valid: true,
            kind: ref.relativePath === "docs" ? "directory" : "file",
            issue: null,
          })),
      },
    });

    await openWorkspaceLinkTarget(routeCtx, {
      relativePath: "apps/desktop/ui/App.tsx",
      basename: "App.tsx",
      explicitDirectory: false,
      line: 12,
      endLine: 20,
    });
    expect(useLayoutStore.getState().sidePaneOpen).toBe(true);
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe(
      `file:${routeCtx.rootKey}:apps/desktop/ui/App.tsx`,
    );
    expect(useWorkbenchSyncStore.getState().pendingFileOpen).toMatchObject({
      rootKey: routeCtx.rootKey,
      relativePath: "apps/desktop/ui/App.tsx",
      line: 12,
      endLine: 20,
    });

    await openWorkspaceLinkTarget(routeCtx, {
      relativePath: "docs",
      basename: "docs",
      explicitDirectory: true,
    });
    expect(useWorkbenchSyncStore.getState().pendingFolderReveal).toMatchObject({
      rootKey: routeCtx.rootKey,
      relativePath: "docs",
      kind: "directory",
    });

    await openWorkspaceLinkTarget(
      routeCtx,
      {
        relativePath: "apps/desktop/ui/App.tsx",
        basename: "App.tsx",
        explicitDirectory: false,
      },
      { preferChangesDiff: true },
    );
    expect(useLayoutStore.getState().activeSidePaneTabId).toBe("changes");
    expect(
      useWorkbenchSyncStore.getState().pendingChangesFileOpen,
    ).toMatchObject({
      rootKey: routeCtx.rootKey,
      relativePath: "apps/desktop/ui/App.tsx",
    });
  });

  test("renders clickable user message reference chips and resolves tool-row file targets", () => {
    const chipHtml = renderToStaticMarkup(
      createElement(
        TooltipProvider,
        null,
        createElement(
          MarkdownWorkspaceContext.Provider,
          { value: WORKSPACE_CTX },
          createElement(
            WorkspaceReferenceChip,
            {
              reference: {
                relativePath: "apps/desktop/ui/App.tsx",
                label: "App.tsx",
                kind: "file",
              },
            },
            "App.tsx",
          ),
        ),
      ),
    );
    expect(chipHtml).toContain("<button");
    expect(chipHtml).toContain('data-testid="user-message-reference-chip"');

    const readItem: ToolCallTurnItem = {
      kind: "tool_call",
      id: "t1",
      callId: "call-1",
      toolKind: "file_read",
      toolName: "Read",
      title: "Read App.tsx",
      status: "completed",
      command: null,
      input: JSON.stringify({
        file_path: "C:\\workspace\\pamu\\apps\\desktop\\ui\\App.tsx",
        offset: 45,
      }),
      inputTruncated: false,
      output: null,
      outputSpans: [],
      outputTruncated: false,
      result: null,
      resultTruncated: false,
      error: null,
      exitCode: null,
      hasMoreDetail: false,
      startedAt: 0,
      completedAt: 1,
    };
    expect(
      resolveToolPrimaryWorkspaceTarget(readItem, WORKSPACE_CTX.executionPath),
    ).toEqual({
      target: {
        relativePath: "apps/desktop/ui/App.tsx",
        basename: "App.tsx",
        explicitDirectory: false,
        line: 45,
      },
      preferChangesDiff: false,
    });

    const changeItem: ToolCallTurnItem = {
      ...readItem,
      id: "t2",
      callId: "call-2",
      toolKind: "file_change",
      toolName: "Edit",
      input: JSON.stringify({ file_path: "apps/desktop/ui/App.tsx" }),
    };
    expect(
      resolveToolPrimaryWorkspaceTarget(
        changeItem,
        WORKSPACE_CTX.executionPath,
      ),
    ).toEqual({
      target: {
        relativePath: "apps/desktop/ui/App.tsx",
        basename: "App.tsx",
        explicitDirectory: false,
      },
      preferChangesDiff: true,
    });

    const arrayChangeItem: ToolCallTurnItem = {
      ...changeItem,
      id: "t3",
      callId: "call-3",
      input: JSON.stringify([
        { path: "apps/desktop/ui/App.tsx", kind: "modify" },
      ]),
    };
    expect(
      resolveToolPrimaryWorkspaceTarget(
        arrayChangeItem,
        WORKSPACE_CTX.executionPath,
      )?.target.relativePath,
    ).toBe("apps/desktop/ui/App.tsx");

    const truncatedInputItem: ToolCallTurnItem = {
      ...readItem,
      id: "t4",
      callId: "call-4",
      input: `{"file_path":"apps/desktop/ui/App.tsx","extra":"${"x".repeat(4200)}`,
      inputTruncated: true,
    };
    expect(
      resolveToolPrimaryWorkspaceTarget(
        truncatedInputItem,
        WORKSPACE_CTX.executionPath,
      )?.target.relativePath,
    ).toBe("apps/desktop/ui/App.tsx");
  });

  test("enforces bounded LRU caps for workspace link resolution and local image caches", async () => {
    installTestTransports({
      agent: {
        validateWorkspaceReferences: async ({ references }) =>
          references.map((ref) => ({
            relativePath: ref.relativePath,
            valid: true,
            kind: "file",
            issue: null,
          })),
        readWorkspaceFilePreview: async ({ relativePath }) => ({
          kind: "image",
          relativePath,
          mimeType: "image/png",
          byteLength: 4,
          dataBase64: "AAAA",
        }),
      },
    });

    const linkCtx: MarkdownWorkspaceContextValue = {
      ...WORKSPACE_CTX,
      rootKey: "ws-link-cap::main",
    };
    for (let i = 0; i < MAX_LINK_RESOLUTION_CACHE + 10; i += 1) {
      await resolveWorkspaceLinkEntry(linkCtx, {
        relativePath: `src/file-${i}.ts`,
        basename: `file-${i}.ts`,
        explicitDirectory: false,
      });
    }
    expect(getWorkspaceLinkResolutionCacheSize()).toBe(
      MAX_LINK_RESOLUTION_CACHE,
    );

    const imgCtx: MarkdownWorkspaceContextValue = {
      ...WORKSPACE_CTX,
      rootKey: "ws-img-cap::main",
    };
    for (let i = 0; i < MAX_WORKSPACE_IMAGE_CACHE + 10; i += 1) {
      await loadWorkspaceMarkdownImageDataUrl(imgCtx, `assets/img-${i}.png`);
    }
    expect(getWorkspaceImageCacheSize()).toBe(MAX_WORKSPACE_IMAGE_CACHE);
  });
});
