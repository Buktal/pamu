/**
 * TDD tests verifying ExecutionRoot forwarding across Composer `@` reference validation,
 * drag-drop path resolution, and headless turn submission.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { GitStatusSnapshot, WorkspaceReference } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { routeComposerDrop } from "@/features/threads/composer/composerDropRouter";
import { annotateReferencesBeforeSubmit } from "@/features/threads/composer-editor/annotateReferencesBeforeSubmit";
import {
  buildWorkspaceReferenceMarkdown,
  isVirtualWorkspaceReferenceKind,
  normalizeWorkspaceReferenceKind,
} from "@/features/threads/composer-editor/referenceMarkdown";
import {
  filterVirtualMentionEntries,
  resolveVirtualMentionContext,
  VIRTUAL_MENTION_ENTRIES,
} from "@/features/threads/composer-editor/virtual-context/virtualContextMentions";
import { submitComposerTurn } from "@/features/threads/submission/turnSubmission";
import { TurnSubmitGuard } from "@/features/threads/submission/turnSubmitGuard";
import { buildExecutionRootKey } from "@/lib/executionRoot";
import { registerTerminalTailReader } from "@/state";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
});

describe("ExecutionRoot composer @ reference & drop forwarding", () => {
  test("annotateReferencesBeforeSubmit forwards workspaceId and worktreePath", async () => {
    const calls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      references: WorkspaceReference[];
    }> = [];

    const result = await annotateReferencesBeforeSubmit({
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      references: [{ relativePath: "src/wt.ts", label: "wt.ts", kind: "file" }],
      applyValidations: () => 0,
      validator: async (params) => {
        calls.push({ ...params });
        return [
          { relativePath: "src/wt.ts", valid: true, kind: "file", issue: null },
        ];
      },
    });

    expect(result.warningCount).toBe(0);
    expect(calls).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        references: [
          { relativePath: "src/wt.ts", label: "wt.ts", kind: "file" },
        ],
      },
    ]);
  });

  test("routeComposerDrop resolves paths inside worktree execution root and forwards workspaceId/worktreePath", async () => {
    const validatedCalls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
    }> = [];
    const inserted: WorkspaceReference[] = [];
    const enqueued: string[] = [];

    installTestTransports({
      agent: {
        validateWorkspaceReferences: async (params) => {
          validatedCalls.push({
            workspaceId: params.workspaceId,
            worktreePath: params.worktreePath,
          });
          return params.references.map((ref) => ({
            relativePath: ref.relativePath,
            valid: true,
            kind: "file",
            issue: null,
          }));
        },
      },
    });

    await routeComposerDrop(
      {
        kind: "paths",
        paths: ["/wt/a/pamu/src/wt.ts", "/repos/pamu/src/main.ts"],
      },
      {
        workspacePath: "/wt/a/pamu",
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
        insertWorkspaceReference: (ref) => inserted.push(ref),
        enqueueLocalPaths: (paths) => enqueued.push(...paths),
        stageBrowserFiles: () => {},
      },
    );

    expect(validatedCalls).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
      },
    ]);
    expect(inserted.map((r) => r.relativePath)).toEqual(["src/wt.ts"]);
    // File from main repo is outside the active worktree execution root -> routed as external attachment.
    expect(enqueued).toEqual(["/repos/pamu/src/main.ts"]);
  });

  test("submitComposerTurn forwards workspaceId and worktreePath to pre-submit reference validator", async () => {
    const received: Array<{
      workspaceId: string | null | undefined;
      worktreePath?: string | null;
    }> = [];

    installTestTransports({
      agent: {
        sendTurn: async () => {},
        validateWorkspaceReferences: async (params) => {
          received.push({
            workspaceId: params.workspaceId,
            worktreePath: params.worktreePath,
          });
          return params.references.map((ref) => ({
            relativePath: ref.relativePath,
            valid: true,
            kind: "file",
            issue: null,
          }));
        },
      },
      shell: {
        updateDesktopSettings: async (patch) =>
          applySettingsPatch(DEFAULT_DESKTOP_SETTINGS, patch),
      },
    });

    const outcome = await submitComposerTurn({
      canSubmit: true,
      guard: new TurnSubmitGuard(),
      workspacePath: "/wt/a/pamu",
      workspaceId: "ws-1",
      worktreePath: "/wt/a/pamu",
      execution: {
        instanceId: "claude",
        permissionMode: "auto_edit",
        modelId: null,
        reasoningEffort: null,
      },
      readSnapshot: () => ({
        prompt: "Check @src/wt.ts",
        references: [
          { relativePath: "src/wt.ts", label: "wt.ts", kind: "file" },
        ],
        richDraft: null,
      }),
      readReadyAttachments: () => [],
      applyReferenceValidations: () => 0,
      resolveTargetThreadId: async () => "thread-wt-a",
      onSubmittingChange: () => {},
      onBeforeSend: () => {},
      onSuccess: () => {},
      onFailure: () => {},
      fallbackError: "send failed",
    });

    expect(outcome).toEqual({ status: "sent", threadId: "thread-wt-a" });
    expect(received).toEqual([
      {
        workspaceId: "ws-1",
        worktreePath: "/wt/a/pamu",
      },
    ]);
  });

  test("virtual @ mentions filter by query and serialize cleanly without filesystem paths", () => {
    expect(filterVirtualMentionEntries("").map((e) => e.id)).toEqual([
      "git",
      "diff",
      "branch",
      "terminal",
    ]);
    expect(filterVirtualMentionEntries("br").map((e) => e.id)).toEqual([
      "branch",
    ]);
    expect(filterVirtualMentionEntries("term").map((e) => e.id)).toEqual([
      "terminal",
    ]);
    expect(filterVirtualMentionEntries("patch").map((e) => e.id)).toEqual([
      "diff",
    ]);
    expect(filterVirtualMentionEntries("unknown-xyz")).toEqual([]);

    expect(isVirtualWorkspaceReferenceKind("git_diff")).toBe(true);
    expect(isVirtualWorkspaceReferenceKind("git_branch")).toBe(true);
    expect(isVirtualWorkspaceReferenceKind("terminal")).toBe(true);
    expect(isVirtualWorkspaceReferenceKind("file")).toBe(false);
    expect(normalizeWorkspaceReferenceKind("git_diff")).toBe("git_diff");
    expect(normalizeWorkspaceReferenceKind("git_branch")).toBe("git_branch");
    expect(normalizeWorkspaceReferenceKind("terminal")).toBe("terminal");
    expect(normalizeWorkspaceReferenceKind("invalid")).toBe("file");

    expect(
      buildWorkspaceReferenceMarkdown({
        relativePath: "@diff",
        label: "@diff",
        kind: "git_diff",
      }),
    ).toBe("@diff");
    expect(
      buildWorkspaceReferenceMarkdown({
        relativePath: "@branch",
        label: "branch",
        kind: "git_branch",
      }),
    ).toBe("@branch");
    expect(
      buildWorkspaceReferenceMarkdown({
        relativePath: "src/app.ts",
        label: "app.ts",
        kind: "file",
      }),
    ).toBe("[app.ts](./src/app.ts)");
  });

  test("annotateReferencesBeforeSubmit skips filesystem path validation for virtual context chips", async () => {
    const validatorCalls: WorkspaceReference[][] = [];
    const virtualOnly: WorkspaceReference[] = [
      { relativePath: "@diff", label: "@diff", kind: "git_diff" },
      { relativePath: "@branch", label: "@branch", kind: "git_branch" },
      { relativePath: "@terminal", label: "@terminal", kind: "terminal" },
    ];

    const standalone = await annotateReferencesBeforeSubmit({
      workspaceId: null,
      references: virtualOnly,
      applyValidations: () => 0,
      validator: async (params) => {
        validatorCalls.push(params.references);
        return [];
      },
    });
    expect(standalone.warningCount).toBe(0);
    expect(validatorCalls).toHaveLength(0);
    expect(standalone.validations.every((v) => v.valid)).toBe(true);

    // Mixed virtual + file references send only the filesystem reference to the validator.
    const mixed = await annotateReferencesBeforeSubmit({
      workspaceId: "ws-1",
      references: [
        ...virtualOnly,
        { relativePath: "src/index.ts", label: "index.ts", kind: "file" },
      ],
      applyValidations: () => 0,
      validator: async (params) => {
        validatorCalls.push(params.references);
        return [
          {
            relativePath: "src/index.ts",
            valid: true,
            kind: "file",
            issue: null,
          },
        ];
      },
    });
    expect(mixed.warningCount).toBe(0);
    expect(validatorCalls).toEqual([
      [{ relativePath: "src/index.ts", label: "index.ts", kind: "file" }],
    ]);
  });

  test("resolveVirtualMentionContext handles non-Git, clean repo, dirty diff, and terminal empty/populated states", async () => {
    const makeGitSnapshot = (
      overrides: Partial<GitStatusSnapshot> = {},
    ): GitStatusSnapshot => ({
      workspaceId: "ws-1",
      worktreePath: null,
      executionRootKey: "main",
      summary: {
        available: true,
        reason: null,
        repoRoot: "/repo",
        workspacePrefix: null,
        currentBranch: "feat/virtual-mentions",
        detachedHead: false,
        headOid: "abcdef123456",
        upstreamBranch: "origin/feat/virtual-mentions",
        aheadCount: 1,
        behindCount: 0,
        defaultBranch: "main",
        remotes: ["origin"],
        dirty: false,
        unstagedCount: 0,
        stagedCount: 0,
        conflictedCount: 0,
        totalAdditions: 0,
        totalDeletions: 0,
        userName: "Dev",
        userEmail: "dev@example.com",
        operationInProgress: null,
        preparedCommitMessage: null,
        headCommitMessage: "feat: initial",
      },
      unstaged: [],
      staged: [],
      ...overrides,
    });

    const entryById = (id: "git" | "diff" | "branch" | "terminal") => {
      const found = VIRTUAL_MENTION_ENTRIES.find((item) => item.id === id);
      if (!found) throw new Error(`missing virtual entry ${id}`);
      return found;
    };

    // Non-Git repository returns non-blocking empty notice for @git, @diff, and @branch.
    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeGitSnapshot({
            summary: {
              ...makeGitSnapshot().summary,
              available: false,
              reason: "not_repository",
            },
          }),
      },
    });
    for (const id of ["git", "diff", "branch"] as const) {
      const res = await resolveVirtualMentionContext({
        entry: entryById(id),
        workspaceId: "ws-1",
        worktreePath: null,
      });
      expect(res).toEqual({
        status: "empty",
        noticeKey: "composer.mentionGitNotRepo",
      });
    }

    // Clean Git repo returns no-changes notice for @diff, and resolves metadata for @branch.
    installTestTransports({
      agent: {
        getGitStatus: async () => makeGitSnapshot(),
      },
    });
    expect(
      await resolveVirtualMentionContext({
        entry: entryById("diff"),
        workspaceId: "ws-1",
        worktreePath: null,
      }),
    ).toEqual({
      status: "empty",
      noticeKey: "composer.mentionGitNoChanges",
    });
    const branchRes = await resolveVirtualMentionContext({
      entry: entryById("branch"),
      workspaceId: "ws-1",
      worktreePath: null,
    });
    expect(branchRes.status).toBe("resolved");
    if (branchRes.status === "resolved") {
      expect(branchRes.reference.kind).toBe("git_branch");
      expect(branchRes.markdownBlock).toContain(
        "Branch: feat/virtual-mentions",
      );
    }

    // Dirty Git repo resolves bounded diff patch via getGitDiff.
    installTestTransports({
      agent: {
        getGitStatus: async () =>
          makeGitSnapshot({
            summary: {
              ...makeGitSnapshot().summary,
              dirty: true,
              unstagedCount: 1,
              totalAdditions: 2,
            },
            unstaged: [
              {
                path: "src/app.ts",
                workspaceRelativePath: "src/app.ts",
                originalPath: null,
                kind: "modified",
                additions: 2,
                deletions: 0,
                isBinary: false,
                staged: false,
                conflicted: false,
                untracked: false,
              },
            ],
          }),
        getGitDiff: async () => ({
          path: "src/app.ts",
          scope: "unstaged",
          patch: "@@ -1 +1,3 @@\n+const ok = true;",
          oldContent: null,
          newContent: null,
          isBinary: false,
          truncated: false,
          byteLength: 32,
          limitBytes: 8_388_608,
        }),
      },
    });
    const diffRes = await resolveVirtualMentionContext({
      entry: entryById("diff"),
      workspaceId: "ws-1",
      worktreePath: null,
    });
    expect(diffRes.status).toBe("resolved");
    if (diffRes.status === "resolved") {
      expect(diffRes.reference.kind).toBe("git_diff");
      expect(diffRes.markdownBlock).toContain("```diff");
      expect(diffRes.markdownBlock).toContain("+const ok = true;");
    }

    // @terminal returns unavailable when no tab is open, empty when buffer is empty, and resolved when active.
    expect(
      await resolveVirtualMentionContext({
        entry: entryById("terminal"),
        workspaceId: "ws-1",
        worktreePath: null,
      }),
    ).toEqual({
      status: "empty",
      noticeKey: "composer.mentionTerminalUnavailable",
    });

    const rootKey = buildExecutionRootKey("ws-1", null);
    let currentTail = { text: "   ", truncated: false };
    const unregister = registerTerminalTailReader({
      rootKey,
      terminalId: "term-1",
      label: "pamu 1",
      isFocused: true,
      readTail: () => currentTail,
    });
    try {
      expect(
        await resolveVirtualMentionContext({
          entry: entryById("terminal"),
          workspaceId: "ws-1",
          worktreePath: null,
        }),
      ).toEqual({
        status: "empty",
        noticeKey: "composer.mentionTerminalEmpty",
      });

      currentTail = { text: "$ bun test\n12 pass", truncated: false };
      const termRes = await resolveVirtualMentionContext({
        entry: entryById("terminal"),
        workspaceId: "ws-1",
        worktreePath: null,
      });
      expect(termRes.status).toBe("resolved");
      if (termRes.status === "resolved") {
        expect(termRes.reference.kind).toBe("terminal");
        expect(termRes.markdownBlock).toContain("```terminal (pamu 1)");
        expect(termRes.markdownBlock).toContain("12 pass");
      }
    } finally {
      unregister();
    }
  });
});
