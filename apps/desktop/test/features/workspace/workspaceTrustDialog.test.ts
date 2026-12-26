/**
 * Layer 1 acceptance tests for the "Trust this workspace?" confirmation modal.
 * Verifies full physical path rendering, Cancel-first default focus, global Enter blocking,
 * cancel-never-registers guarantee, and confirm-never-persists/never-grants-extension-trust boundary.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Workspace } from "@pamu/contracts";
import { QueryClient } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { installTestTransports } from "#test/support/transportHarness";
import { Dialog } from "@/components/ui/dialog";
import {
  handleWorkspaceTrustKeyDown,
  openWorkspaceWithPicker,
  useWorkspaceTrustStore,
  WorkspaceTrustDialogBody,
} from "@/features/workspace";

function makeWorkspace(overrides: Partial<Workspace> = {}): Workspace {
  return {
    id: "ws-trust-1",
    name: "stranger-repo",
    path: "D:/Projects/untrusted/very-long-nested-folder/stranger-repo",
    available: true,
    isGitRepo: true,
    gitBranch: "main",
    lastOpenedAt: 1,
    defaultInstanceId: null,
    defaultModelId: null,
    defaultPermissionMode: null,
    ...overrides,
  };
}

describe("WorkspaceTrustDialog (Layer 1 untrusted workspace confirmation)", () => {
  beforeEach(() => {
    resetAppStateForTests();
  });

  afterEach(() => {
    resetAppStateForTests();
  });

  test("renders full physical path in monospace scrollable box with Cancel as default focus", () => {
    const fullPath =
      "D:/Users/dev/untrusted-repos/organization/deeply/nested/project-with-mcp";
    const html = renderToStaticMarkup(
      createElement(
        Dialog,
        { open: true },
        createElement(WorkspaceTrustDialogBody, {
          workspacePath: fullPath,
          onCancel: () => {},
          onConfirm: () => {},
        }),
      ),
    );

    expect(html).toContain('data-testid="workspace-trust-path"');
    expect(html).toContain(fullPath);
    expect(html).toContain("font-mono");
    expect(html).toContain("text-sm");
    expect(html).toContain("overflow-auto");
    expect(html).not.toContain("完整物理路径");
    expect(html).not.toContain("Full physical path");
    expect(html).toContain('data-testid="workspace-trust-cancel"');
    expect(html).toContain('data-default-focus="true"');
    expect(html).not.toContain("autofocus");
    expect(html).toContain('data-testid="workspace-trust-confirm"');
    // Confirm button must NOT carry default-focus marker.
    const confirmIdx = html.indexOf('data-testid="workspace-trust-confirm"');
    const confirmSlice = html.slice(
      Math.max(0, confirmIdx - 120),
      confirmIdx + 120,
    );
    expect(confirmSlice).not.toContain('data-default-focus="true"');
  });

  test("blocks global Enter key unless focus is explicitly on an action button", () => {
    let prevented = false;
    const blocked = handleWorkspaceTrustKeyDown({
      key: "Enter",
      target: {
        tagName: "DIV",
        getAttribute: () => null,
      } as unknown as EventTarget,
      preventDefault: () => {
        prevented = true;
      },
    });
    expect(blocked).toBe(true);
    expect(prevented).toBe(true);

    let confirmPrevented = false;
    const allowedOnConfirm = handleWorkspaceTrustKeyDown({
      key: "Enter",
      target: {
        tagName: "BUTTON",
        getAttribute: (name: string) =>
          name === "data-workspace-trust-action" ? "confirm" : null,
      } as unknown as EventTarget,
      preventDefault: () => {
        confirmPrevented = true;
      },
    });
    expect(allowedOnConfirm).toBe(false);
    expect(confirmPrevented).toBe(false);
  });

  test("cancelling the modal never registers the workspace or grants any extension trust", async () => {
    const queryClient = new QueryClient();
    let registerCalls = 0;
    let grantTrustCalls = 0;
    const pickedPath = "D:/stranger/repo-cancel";

    installTestTransports({
      shell: {
        pickWorkspaceDirectory: async () => pickedPath,
      },
      agent: {
        registerWorkspace: async (path) => {
          registerCalls += 1;
          return makeWorkspace({ path });
        },
        grantWorkspaceExtensionTrust: async () => {
          grantTrustCalls += 1;
          return [];
        },
      },
    });

    const openPromise = openWorkspaceWithPicker({ queryClient });
    // Yield microtasks until pickWorkspaceDirectory resolves and opens the modal.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const pending = useWorkspaceTrustStore.getState().pending;
    expect(pending?.path).toBe(pickedPath);
    useWorkspaceTrustStore.getState().respond(false);

    const result = await openPromise;
    expect(result).toBeNull();
    expect(registerCalls).toBe(0);
    expect(grantTrustCalls).toBe(0);
    expect(useWorkspaceTrustStore.getState().pending).toBeNull();
  });

  test("confirming registers the workspace once without persisting trust or granting extension trust", async () => {
    const queryClient = new QueryClient();
    const registeredPaths: string[] = [];
    let grantTrustCalls = 0;
    const pickedPath = "D:/stranger/repo-confirm";

    installTestTransports({
      shell: {
        pickWorkspaceDirectory: async () => pickedPath,
      },
      agent: {
        registerWorkspace: async (path) => {
          registeredPaths.push(path);
          return makeWorkspace({ id: "ws-confirmed", path });
        },
        grantWorkspaceExtensionTrust: async () => {
          grantTrustCalls += 1;
          return [];
        },
      },
    });

    // First addition prompts and confirms.
    const firstPromise = openWorkspaceWithPicker({ queryClient });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useWorkspaceTrustStore.getState().pending?.path).toBe(pickedPath);
    useWorkspaceTrustStore.getState().respond(true);
    const first = await firstPromise;
    expect(first?.id).toBe("ws-confirmed");
    expect(registeredPaths).toEqual([pickedPath]);
    expect(grantTrustCalls).toBe(0);

    // Adding the same folder again MUST still prompt (confirmation is never persisted).
    const secondPromise = openWorkspaceWithPicker({ queryClient });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useWorkspaceTrustStore.getState().pending?.path).toBe(pickedPath);
    useWorkspaceTrustStore.getState().respond(false);
    const second = await secondPromise;
    expect(second).toBeNull();
    expect(registeredPaths).toEqual([pickedPath]);
    expect(grantTrustCalls).toBe(0);
  });
});
