/**
 * TDD tests verifying ExecutionRoot forwarding across Composer `@` reference validation,
 * drag-drop path resolution, and headless turn submission.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkspaceReference } from "@pamu/contracts";
import {
  installTestTransports,
  resetTestTransports,
} from "#test/support/transportHarness";
import { routeComposerDrop } from "@/features/threads/composer/composerDropRouter";
import { validateReferencesBeforeSubmit } from "@/features/threads/composer-editor/validateReferencesBeforeSubmit";
import { submitComposerTurn } from "@/features/threads/submission/turnSubmission";
import { TurnSubmitGuard } from "@/features/threads/submission/turnSubmitGuard";
import {
  applySettingsPatch,
  DEFAULT_DESKTOP_SETTINGS,
} from "@/state/settings/desktopSettingsModel";

afterEach(() => {
  resetTestTransports();
});

describe("ExecutionRoot composer @ reference & drop forwarding", () => {
  test("validateReferencesBeforeSubmit forwards workspaceId and worktreePath", async () => {
    const calls: Array<{
      workspaceId: string;
      worktreePath?: string | null;
      references: WorkspaceReference[];
    }> = [];

    const result = await validateReferencesBeforeSubmit({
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

    expect(result.ok).toBe(true);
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
      onInvalidReferences: () => {},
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
});
