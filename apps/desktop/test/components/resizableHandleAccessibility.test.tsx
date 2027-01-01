/**
 * Accessibility contract tests for `ResizableHandle` and its desktop call sites.
 * Verifies compile-time enforcement of `aria-label` / `aria-labelledby`, static coverage across
 * all `apps/desktop/ui` call sites, and runtime `role="separator"` accessible names in
 * `WorkspaceChangesPane` and `TerminalDrawer` across `zh-CN` and `en-US`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type {
  GitStatusSnapshot,
  TerminalSessionInfo,
  Workspace,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@/components/ui/resizable";
import { TooltipProvider } from "@/components/ui/tooltip";
import { TerminalDrawer } from "@/features/terminal/TerminalDrawer";
import { createTerminalStore } from "@/features/terminal/terminalStore";
import { WorkspaceChangesPane } from "@/features/workspace/changes/WorkspaceChangesPane";
import { workspaceGitStore } from "@/features/workspace/git";
import i18n from "@/i18n";
import { deriveExecutionRootContext } from "@/lib/executionRoot";

const UI_ROOT = resolve(import.meta.dir, "..", "..", "ui");

const SAMPLE_WORKSPACE: Workspace = {
  id: "ws-a11y",
  path: "/workspaces/pamu",
  name: "Pamu",
  available: true,
  isGitRepo: true,
  gitBranch: "main",
  lastOpenedAt: 1_700_000_000_000,
  defaultInstanceId: null,
  defaultModelId: null,
  defaultPermissionMode: null,
  autoRunWorktreeSetup: false,
};

const SAMPLE_ROOT = (() => {
  const ctx = deriveExecutionRootContext({
    workspace: SAMPLE_WORKSPACE,
    thread: null,
  });
  if (!ctx) throw new Error("Expected execution root for sample workspace");
  return ctx;
})();

// Recursively collects all `.tsx` source files under `dir`, skipping `components/ui`.
function collectTsxFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "ui") continue;
      results.push(...collectTsxFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".tsx")) {
      results.push(full);
    }
  }
  return results;
}

// Extracts opening HTML tags that carry `role="separator"` for WCAG 4.1.2 assertions.
function extractSeparatorTags(html: string): string[] {
  return [...html.matchAll(/<[^>]*\brole="separator"[^>]*>/g)].map(
    (match) => match[0],
  );
}

// Builds a minimal TerminalSessionInfo fixture for split terminal rendering tests.
function makeTerminalSession(
  terminalId: string,
  label: string,
): TerminalSessionInfo {
  const now = 1_700_000_000_000;
  return {
    terminalId,
    workspaceId: SAMPLE_WORKSPACE.id,
    worktreePath: null,
    executionRootKey: SAMPLE_ROOT.rootKey,
    cwd: SAMPLE_WORKSPACE.path,
    shell: "/bin/bash",
    label,
    status: "running",
    pid: 1234,
    exitCode: null,
    exitSignal: null,
    cols: 80,
    rows: 24,
    error: null,
    createdAt: now,
    updatedAt: now,
  };
}

// Builds a minimal GitStatusSnapshot with one unstaged modified file.
function makeGitStatus(): GitStatusSnapshot {
  return {
    workspaceId: SAMPLE_WORKSPACE.id,
    worktreePath: null,
    executionRootKey: SAMPLE_ROOT.rootKey,
    summary: {
      available: true,
      reason: null,
      repoRoot: SAMPLE_WORKSPACE.path,
      workspacePrefix: null,
      currentBranch: "main",
      detachedHead: false,
      headOid: "abc1234567890",
      upstreamBranch: "origin/main",
      aheadCount: 0,
      behindCount: 0,
      defaultBranch: "main",
      remotes: [],
      dirty: true,
      unstagedCount: 1,
      stagedCount: 0,
      conflictedCount: 0,
      operationInProgress: null,
      preparedCommitMessage: null,
      headCommitMessage: null,
      totalAdditions: 3,
      totalDeletions: 1,
      userName: "Test User",
      userEmail: "test@example.com",
    },
    unstaged: [
      {
        path: "src/index.ts",
        workspaceRelativePath: "src/index.ts",
        originalPath: null,
        kind: "modified",
        additions: 3,
        deletions: 1,
        isBinary: false,
        staged: false,
        conflicted: false,
        untracked: false,
      },
    ],
    staged: [],
  };
}

// Compile-time contract verification: TypeScript must accept `aria-label` or `aria-labelledby`
// and reject calls omitting both.
function _assertResizableHandleTypeContract() {
  const validWithLabel = <ResizableHandle aria-label="Resize panes" />;
  const validWithLabelledBy = <ResizableHandle aria-labelledby="pane-title" />;
  // @ts-expect-error ResizableHandle requires aria-label or aria-labelledby.
  const invalidMissingName = <ResizableHandle className="w-px" />;
  // @ts-expect-error ResizableHandle rejects undefined aria-label without aria-labelledby.
  const invalidUndefinedLabel = <ResizableHandle aria-label={undefined} />;
  return [
    validWithLabel,
    validWithLabelledBy,
    invalidMissingName,
    invalidUndefinedLabel,
  ];
}
void _assertResizableHandleTypeContract;

afterEach(() => {
  resetAppStateForTests();
});

describe("ResizableHandle WCAG 2.2 SC 4.1.2 accessible name contract", () => {
  test("renders role='separator' with aria-label or aria-labelledby", () => {
    const html = renderToStaticMarkup(
      <ResizablePanelGroup orientation="horizontal">
        <ResizablePanel id="left">Left</ResizablePanel>
        <ResizableHandle aria-label="Resize left and right panes" />
        <ResizablePanel id="right">Right</ResizablePanel>
      </ResizablePanelGroup>,
    );
    const separators = extractSeparatorTags(html);
    expect(separators).toHaveLength(1);
    expect(separators[0]).toContain('aria-label="Resize left and right panes"');

    const labelledByHtml = renderToStaticMarkup(
      <ResizablePanelGroup orientation="horizontal">
        <ResizablePanel id="left">Left</ResizablePanel>
        <ResizableHandle aria-labelledby="split-heading" />
        <ResizablePanel id="right">Right</ResizablePanel>
      </ResizablePanelGroup>,
    );
    const labelledBySeparators = extractSeparatorTags(labelledByHtml);
    expect(labelledBySeparators).toHaveLength(1);
    expect(labelledBySeparators[0]).toContain(
      'aria-labelledby="split-heading"',
    );
  });

  test("static audit: every production ResizableHandle JSX call site provides aria-label or aria-labelledby", () => {
    const files = collectTsxFiles(UI_ROOT);
    const unnamed: string[] = [];
    const jsxTagPattern = /<ResizableHandle\b([\s\S]*?)\/>/g;

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(jsxTagPattern)) {
        const attrs = match[1] ?? "";
        const hasAccessibleName =
          /\baria-label\s*=/.test(attrs) || /\baria-labelledby\s*=/.test(attrs);
        if (!hasAccessibleName) {
          const line = source.slice(0, match.index).split(/\r?\n/).length;
          unnamed.push(
            `${relative(UI_ROOT, file).split("\\").join("/")}:${line}`,
          );
        }
      }
    }

    expect(unnamed).toEqual([]);
  });

  test("TerminalDrawer split handles expose localized aria-label in horizontal and vertical orientations", async () => {
    const orientations = ["horizontal", "vertical"] as const;
    const locales = ["zh-CN", "en-US"] as const;

    for (const locale of locales) {
      await i18n.changeLanguage(locale);
      const t = i18n.getFixedT(locale);

      for (const orientation of orientations) {
        const store = createTerminalStore({
          drawerOpen: true,
          byRoot: {
            [SAMPLE_ROOT.rootKey]: {
              tabs: [
                makeTerminalSession("t-1", "Shell 1"),
                makeTerminalSession("t-2", "Shell 2"),
              ],
              activeTerminalId: "t-1",
              splitLayout: {
                orientation,
                paneTerminalIds: ["t-1", "t-2"],
              },
              creating: false,
              notice: null,
              creationError: null,
            },
          },
        });

        const html = renderToStaticMarkup(
          <I18nextProvider i18n={i18n}>
            <TooltipProvider>
              <TerminalDrawer
                executionRoot={SAMPLE_ROOT}
                terminalStore={store}
              />
            </TooltipProvider>
          </I18nextProvider>,
        );

        const expectedLabel =
          orientation === "horizontal"
            ? t("terminal.splitResizeHorizontalLabel")
            : t("terminal.splitResizeVerticalLabel");
        const separators = extractSeparatorTags(html);
        expect(separators).toHaveLength(1);
        expect(separators[0]).toContain(`aria-label="${expectedLabel}"`);
      }
    }
  });

  test("WorkspaceChangesPane split separator exposes localized aria-label in zh-CN and en-US", async () => {
    workspaceGitStore.setState({
      rootKey: SAMPLE_ROOT.rootKey,
      status: makeGitStatus(),
      loading: false,
      error: null,
      activeSource: "unstaged",
      selectedPath: "src/index.ts",
    });

    const originalGetInitialState = workspaceGitStore.getInitialState;
    workspaceGitStore.getInitialState = workspaceGitStore.getState;
    try {
      for (const locale of ["zh-CN", "en-US"] as const) {
        await i18n.changeLanguage(locale);
        const t = i18n.getFixedT(locale);
        const html = renderToStaticMarkup(
          <I18nextProvider i18n={i18n}>
            <TooltipProvider>
              <WorkspaceChangesPane executionRoot={SAMPLE_ROOT} />
            </TooltipProvider>
          </I18nextProvider>,
        );

        const separators = extractSeparatorTags(html);
        expect(separators).toHaveLength(1);
        expect(separators[0]).toContain(
          `aria-label="${t("git.changesResizeVerticalLabel")}"`,
        );
        expect(
          t("git.changesResizeHorizontalLabel").trim().length,
        ).toBeGreaterThan(0);
      }
    } finally {
      workspaceGitStore.getInitialState = originalGetInitialState;
    }
  });
});
