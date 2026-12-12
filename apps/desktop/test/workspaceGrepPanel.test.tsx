/**
 * Unit tests for W5.4c cross-file full-text Grep grouping and WorkspaceGrepPanel rendering.
 */

import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  groupGrepMatchesByFile,
  WorkspaceGrepPanel,
} from "@/features/workspace/file-tree/WorkspaceGrepPanel";
import i18n from "@/i18n";

describe("W5.4c cross-file workspace Grep panel", () => {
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
          onSelectFile={() => {}}
          onOpenLineExternal={() => {}}
        />
      </I18nextProvider>,
    );
    expect(html).toContain("workspace-grep-panel");
    expect(html).toContain("workspace-grep-input");
  });
});
