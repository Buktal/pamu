/**
 * Unit tests for cross-file full-text Grep grouping and WorkspaceGrepPanel rendering.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  GrepMatchGroupCard,
  groupGrepMatchesByFile,
  WorkspaceGrepPanel,
} from "@/features/workspace/file-tree/WorkspaceGrepPanel";
import i18n from "@/i18n";

describe("cross-file workspace Grep panel", () => {
  test("groups flat grep line matches by relative path in stable order", () => {
    const groups = groupGrepMatchesByFile([
      { relativePath: "src/a.ts", lineNumber: 3, lineText: "const foo = 1;" },
      { relativePath: "src/b.ts", lineNumber: 10, lineText: "export foo;" },
      { relativePath: "src/a.ts", lineNumber: 9, lineText: "return foo;" },
    ]);
    expect(groups.length).toBe(2);
    expect(groups[0].relativePath).toBe("src/a.ts");
    expect(groups[0].fileName).toBe("a.ts");
    expect(groups[0].matches.map((m) => m.lineNumber)).toEqual([3, 9]);
    expect(groups[1].relativePath).toBe("src/b.ts");
    expect(groups[1].matches.map((m) => m.lineNumber)).toEqual([10]);
  });

  test("renders WorkspaceGrepPanel input and empty state cleanly", () => {
    const selected: Array<{ path: string; lineNumber?: number }> = [];
    const html = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <WorkspaceGrepPanel
          executionRoot={{
            workspaceId: "ws-1",
            workspaceName: "demo",
            workspacePath: "/demo",
            worktreePath: null,
            executionPath: "/demo",
            rootKey: "ws-1",
            executionRootKey: "ws-1",
            isWorktree: false,
            workspaceAvailable: true,
            available: true,
            isGitRepo: true,
            gitBranch: "main",
          }}
          onSelectFile={(path, lineNumber) =>
            selected.push({ path, lineNumber })
          }
          onOpenLineExternal={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("workspace-grep-panel");
    expect(html).toContain("workspace-grep-input");
    expect(selected).toEqual([]);

    const groupHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <GrepMatchGroupCard
          group={{
            relativePath: "src/app.ts",
            fileName: "app.ts",
            matches: [
              {
                relativePath: "src/app.ts",
                lineNumber: 42,
                lineText: "const answer = 42;",
              },
            ],
          }}
          onSelectFile={(path, lineNumber) =>
            selected.push({ path, lineNumber })
          }
          onOpenLineExternal={() => {}}
        />
      </I18nextProvider>,
    );
    expect(groupHtml).toContain('data-testid="grep-match-line-42"');
    expect(groupHtml).toContain("const answer = 42;");
  });
});
