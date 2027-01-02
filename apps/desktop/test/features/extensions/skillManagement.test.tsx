/**
 * Behavior tests for canonical `.agents/skills` management UI:
 * mutation target resolution, import/sync/uninstall conflict escalation and explicit overwrite
 * confirmation via `installTestTransports`, and bilingual conflict/uninstall dialog rendering.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ImportLocalSkillRequest,
  InstallRemoteSkillRequest,
  SkillEntry,
  SyncSkillRequest,
  UninstallSkillRequest,
} from "@pamu/contracts";
import { act, createElement, type ReactElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { createToastCapture } from "#test/support/toastCapture";
import { installTestTransports } from "#test/support/transportHarness";
import { searchRemoteSkills } from "@/agent/extensions";
import {
  executeRemoteSkillInstall,
  formatSkillInstallCount,
  type PendingSkillConflict,
  RemoteSkillInstallDialog,
  SkillConflictDialog,
  SkillUninstallDialog,
} from "@/features/extensions/skills";
import {
  confirmSkillConflict,
  executeSkillImport,
  executeSkillSync,
  executeSkillUninstall,
  resolveSkillMutationTarget,
  useSkillManagement,
} from "@/features/extensions/skills/useSkillManagement";
import i18n from "@/i18n";

// Runs an async callback inside a minimal DOM + React 19 `act` host for hook tests.
async function withHookHost(run: (root: Root) => Promise<void>): Promise<void> {
  const ownerDocument = {
    nodeType: 9,
    defaultView: null,
    addEventListener() {},
    removeEventListener() {},
  };
  const container = {
    nodeType: 1,
    tagName: "DIV",
    nodeName: "DIV",
    ownerDocument,
    childNodes: [],
    firstChild: null,
    lastChild: null,
    textContent: "",
    appendChild() {},
    removeChild() {},
    insertBefore() {},
    addEventListener() {},
    removeEventListener() {},
  } as unknown as HTMLElement;
  const originalActEnv = (globalThis as Record<string, unknown>)
    .IS_REACT_ACT_ENVIRONMENT;
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  let root: Root | null = null;
  try {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    Object.defineProperty(globalThis, "document", {
      value: ownerDocument,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "window", {
      value: {
        event: undefined,
        HTMLIFrameElement: class {},
        addEventListener() {},
        removeEventListener() {},
        document: ownerDocument,
      },
      configurable: true,
      writable: true,
    });
    root = createRoot(container);
    await run(root);
  } finally {
    try {
      if (root) {
        await act(async () => {
          root?.unmount();
        });
      }
    } finally {
      if (originalWindow === undefined) {
        Reflect.deleteProperty(globalThis, "window");
      } else {
        Object.defineProperty(globalThis, "window", {
          value: originalWindow,
          configurable: true,
          writable: true,
        });
      }
      if (originalDocument === undefined) {
        Reflect.deleteProperty(globalThis, "document");
      } else {
        Object.defineProperty(globalThis, "document", {
          value: originalDocument,
          configurable: true,
          writable: true,
        });
      }
      (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT =
        originalActEnv;
    }
  }
}

function SkillManagementHarness(props: {
  selectedWorkspaceId: string | null;
  refresh: () => Promise<unknown>;
  onChange: (value: ReturnType<typeof useSkillManagement>) => void;
}) {
  const state = useSkillManagement({
    selectedWorkspaceId: props.selectedWorkspaceId,
    refresh: props.refresh,
  });
  props.onChange(state);
  return null;
}

// Finds the first React element in a tree matching `data-testid`.
function findElementByTestId(
  node: ReactNode,
  testId: string,
): ReactElement<Record<string, unknown>> | null {
  if (!node || typeof node !== "object") return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findElementByTestId(child, testId);
      if (found) return found;
    }
    return null;
  }
  if ("props" in node && node.props && typeof node.props === "object") {
    const props = node.props as Record<string, unknown>;
    if (props["data-testid"] === testId) {
      return node as ReactElement<Record<string, unknown>>;
    }
    if ("children" in props) {
      return findElementByTestId(props.children as ReactNode, testId);
    }
  }
  return null;
}

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

function makeCanonicalSkill(overrides: Partial<SkillEntry> = {}): SkillEntry {
  return {
    id: "workspace:.agents/skills/deploy/SKILL.md",
    name: "deploy",
    description: "Canonical deploy skill",
    descriptionTruncated: false,
    scope: "workspace",
    sourceLabel: ".agents/skills",
    displayPath: ".agents/skills/deploy/SKILL.md",
    relativePath: ".agents/skills/deploy/SKILL.md",
    workspaceId: "ws-1",
    shadowedByWorkspace: false,
    shadowsUserGlobal: false,
    disabledInWorkspace: false,
    userInvocable: true,
    userInvocationOnly: false,
    recognizedBy: ["claude", "codex", "antigravity"],
    canonicalSlug: "deploy",
    managedByPamu: true,
    syncConflicts: [],
    ...overrides,
  };
}

describe("canonical skill management flows", () => {
  test("resolves mutation target strictly for canonical workspace and user_global skills", () => {
    expect(resolveSkillMutationTarget(makeCanonicalSkill())).toEqual({
      scope: "workspace",
      workspaceId: "ws-1",
      skillSlug: "deploy",
    });
    expect(
      resolveSkillMutationTarget(
        makeCanonicalSkill({
          scope: "user_global",
          workspaceId: null,
          canonicalSlug: "global-tdd",
        }),
      ),
    ).toEqual({
      scope: "user_global",
      workspaceId: null,
      skillSlug: "global-tdd",
    });
    expect(
      resolveSkillMutationTarget(makeCanonicalSkill({ canonicalSlug: null })),
    ).toBeNull();
    expect(
      resolveSkillMutationTarget(
        makeCanonicalSkill({ scope: "provider_native" }),
      ),
    ).toBeNull();
  });

  test("escalates import conflict before explicit overwrite confirmation and refreshes on apply", async () => {
    const requests: ImportLocalSkillRequest[] = [];
    installTestTransports({
      agent: {
        importLocalSkill: async (req) => {
          requests.push(req);
          if (!req.overwriteConflicts) {
            return {
              status: "conflict",
              skillSlug: "deploy",
              skillName: "deploy",
              scope: req.scope,
              canonicalPath: ".agents/skills/deploy",
              syncedTargets: [],
              conflicts: [
                {
                  providerId: "antigravity",
                  displayPath: ".gemini/antigravity/skills/deploy",
                  reason: "locally_modified",
                },
              ],
            };
          }
          return {
            status: "applied",
            skillSlug: "deploy",
            skillName: "deploy",
            scope: req.scope,
            canonicalPath: ".agents/skills/deploy",
            syncedTargets: [],
            conflicts: [],
          };
        },
      },
    });

    const pendingConflictRef: { current: PendingSkillConflict | null } = {
      current: null,
    };
    let refreshCount = 0;
    const callbacks = {
      refresh: async () => {
        refreshCount += 1;
      },
      t: i18n.t.bind(i18n),
      setPendingConflict: (value: PendingSkillConflict | null) => {
        pendingConflictRef.current = value;
      },
      setPendingUninstall: () => {},
    };

    const toast = createToastCapture();
    try {
      await executeSkillImport(
        {
          sourcePath: "/tmp/deploy.zip",
          scope: "workspace",
          workspaceId: "ws-1",
          overwriteConflicts: false,
        },
        callbacks,
      );
      expect(refreshCount).toBe(0);
      const importConflict = pendingConflictRef.current;
      if (!importConflict) {
        throw new Error("Expected pending import conflict");
      }
      expect(importConflict.kind).toBe("import");

      const confirmed = confirmSkillConflict(importConflict, callbacks);
      await confirmed.task();
      expect(requests.map((r) => r.overwriteConflicts)).toEqual([false, true]);
      expect(pendingConflictRef.current).toBeNull();
      expect(refreshCount).toBe(1);
      expect(toast.latestNotice()).toContain("deploy");
    } finally {
      toast.dispose();
    }
  });

  test("escalates sync and uninstall conflicts and retries with explicit confirmation flags", async () => {
    const syncCalls: SyncSkillRequest[] = [];
    const uninstallCalls: UninstallSkillRequest[] = [];
    installTestTransports({
      agent: {
        syncSkill: async (req) => {
          syncCalls.push(req);
          return req.overwriteConflicts
            ? {
                status: "applied",
                skillSlug: req.skillSlug,
                skillName: req.skillSlug,
                scope: req.scope,
                canonicalPath: ".agents/skills/deploy",
                syncedTargets: [],
                conflicts: [],
              }
            : {
                status: "conflict",
                skillSlug: req.skillSlug,
                skillName: req.skillSlug,
                scope: req.scope,
                canonicalPath: ".agents/skills/deploy",
                syncedTargets: [],
                conflicts: [
                  {
                    providerId: "claude",
                    displayPath: ".claude/skills/deploy",
                    reason: "unmanaged_existing",
                  },
                ],
              };
        },
        uninstallSkill: async (req) => {
          uninstallCalls.push(req);
          return req.force
            ? {
                status: "applied",
                skillSlug: req.skillSlug,
                scope: req.scope,
                trashedPath: ".agents/skills/deploy",
                removedTargets: [".claude/skills/deploy"],
                skippedTargets: [],
                conflicts: [],
              }
            : {
                status: "conflict",
                skillSlug: req.skillSlug,
                scope: req.scope,
                trashedPath: null,
                removedTargets: [],
                skippedTargets: [],
                conflicts: [
                  {
                    providerId: null,
                    displayPath: ".agents/skills/deploy",
                    reason: "locally_modified",
                  },
                ],
              };
        },
      },
    });

    const pendingConflictRef: { current: PendingSkillConflict | null } = {
      current: null,
    };
    let refreshCount = 0;
    const callbacks = {
      refresh: async () => {
        refreshCount += 1;
      },
      t: i18n.t.bind(i18n),
      setPendingConflict: (value: PendingSkillConflict | null) => {
        pendingConflictRef.current = value;
      },
      setPendingUninstall: () => {},
    };

    const toast = createToastCapture();
    try {
      await executeSkillSync(
        {
          skillSlug: "deploy",
          skillName: "deploy",
          scope: "workspace",
          workspaceId: "ws-1",
          overwriteConflicts: false,
        },
        callbacks,
      );
      const syncConflict = pendingConflictRef.current;
      if (!syncConflict) {
        throw new Error("Expected pending sync conflict");
      }
      expect(syncConflict.kind).toBe("sync");
      await confirmSkillConflict(syncConflict, callbacks).task();
      expect(syncCalls.map((c) => c.overwriteConflicts)).toEqual([false, true]);
      expect(refreshCount).toBe(1);

      await executeSkillUninstall(
        {
          skillSlug: "deploy",
          skillName: "deploy",
          scope: "workspace",
          workspaceId: "ws-1",
          force: false,
        },
        callbacks,
      );
      const uninstallConflict = pendingConflictRef.current;
      if (!uninstallConflict) {
        throw new Error("Expected pending uninstall conflict");
      }
      expect(uninstallConflict.kind).toBe("uninstall");
      await confirmSkillConflict(uninstallConflict, callbacks).task();
      expect(uninstallCalls.map((c) => c.force)).toEqual([false, true]);
      expect(refreshCount).toBe(2);
      expect(toast.latestNotice()).toContain("deploy");
    } finally {
      toast.dispose();
    }
  });

  test("renders conflict and uninstall dialog props cleanly without throwing", async () => {
    const conflict: PendingSkillConflict = {
      kind: "import",
      sourcePath: "/tmp/deploy.zip",
      scope: "workspace",
      workspaceId: "ws-1",
      skillName: "deploy",
      conflicts: [
        {
          providerId: "antigravity",
          displayPath: ".gemini/antigravity/skills/deploy",
          reason: "locally_modified",
        },
      ],
    };

    const closedConflictHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <SkillConflictDialog
          conflict={null}
          onClose={() => {}}
          onConfirm={() => {}}
        />
        <SkillUninstallDialog
          skill={null}
          onClose={() => {}}
          onConfirm={() => {}}
        />
      </I18nextProvider>,
    );
    expect(closedConflictHtml).toBe("");

    // Confirm bilingual copy keys exist and resolve non-empty in both locales.
    for (const lang of ["zh-CN", "en-US"] as const) {
      await i18n.changeLanguage(lang);
      expect(
        i18n.t("extensions.skills.conflictDialog.importDescription", {
          name: conflict.skillName,
        }),
      ).toContain("deploy");
      expect(
        i18n.t("extensions.skills.uninstallDialog.description", {
          name: conflict.skillName,
        }),
      ).toContain("deploy");
      expect(i18n.t("errors.codes.skill_archive_too_large")).not.toBe(
        "errors.codes.skill_archive_too_large",
      );
      expect(i18n.t("errors.codes.skill_unsafe_path")).not.toBe(
        "errors.codes.skill_unsafe_path",
      );
      expect(i18n.t("errors.codes.skill_registry_unavailable")).not.toBe(
        "errors.codes.skill_registry_unavailable",
      );
      expect(i18n.t("errors.codes.skill_remote_source_invalid")).not.toBe(
        "errors.codes.skill_remote_source_invalid",
      );
      expect(i18n.t("errors.codes.skill_remote_target_blocked")).not.toBe(
        "errors.codes.skill_remote_target_blocked",
      );
      expect(i18n.t("errors.codes.skill_remote_download_failed")).not.toBe(
        "errors.codes.skill_remote_download_failed",
      );
    }
  });

  test("searches skills.sh, installs remote repos, and escalates remote overwrite conflicts", async () => {
    const installRequests: InstallRemoteSkillRequest[] = [];
    installTestTransports({
      agent: {
        searchRemoteSkills: async (req) => ({
          query: req.query,
          items: [
            {
              id: "acme/skills/react-audit",
              skillId: "react-audit",
              name: "React Audit",
              description: "Audit React hooks and state",
              source: "acme/skills",
              subpath: "skills/react-audit",
              installs: 3842,
              url: "https://skills.sh/acme/skills/react-audit",
            },
          ],
          truncated: false,
        }),
        installRemoteSkill: async (req) => {
          installRequests.push(req);
          if (!req.overwriteConflicts) {
            return {
              status: "conflict",
              skillSlug: "react-audit",
              skillName: "React Audit",
              scope: req.scope,
              canonicalPath: ".agents/skills/react-audit",
              syncedTargets: [],
              conflicts: [
                {
                  providerId: null,
                  displayPath: ".agents/skills/react-audit",
                  reason: "locally_modified",
                },
              ],
            };
          }
          return {
            status: "applied",
            skillSlug: "react-audit",
            skillName: "React Audit",
            scope: req.scope,
            canonicalPath: ".agents/skills/react-audit",
            syncedTargets: [],
            conflicts: [],
          };
        },
      },
    });

    const searched = await searchRemoteSkills({ query: "react" });
    expect(searched.items).toHaveLength(1);
    expect(formatSkillInstallCount(searched.items[0].installs ?? 0)).toBe(
      "3.8k",
    );
    expect(formatSkillInstallCount(1_250_000)).toBe("1.3M");
    expect(formatSkillInstallCount(42)).toBe("42");

    const pendingConflictRef: { current: PendingSkillConflict | null } = {
      current: null,
    };
    let refreshCount = 0;
    let closeCount = 0;
    const callbacks = {
      refresh: async () => {
        refreshCount += 1;
      },
      t: i18n.t.bind(i18n),
      setPendingConflict: (value: PendingSkillConflict | null) => {
        pendingConflictRef.current = value;
      },
      setPendingUninstall: () => {},
      onAppliedOrConflict: () => {
        closeCount += 1;
      },
    };

    const toast = createToastCapture();
    try {
      await executeRemoteSkillInstall(
        {
          source: searched.items[0].source,
          subpath: searched.items[0].subpath,
          skillId: searched.items[0].skillId,
          scope: "workspace",
          workspaceId: "ws-1",
          overwriteConflicts: false,
        },
        callbacks,
      );
      expect(refreshCount).toBe(0);
      expect(closeCount).toBe(1);
      const conflict = pendingConflictRef.current;
      if (conflict?.kind !== "remote") {
        throw new Error("Expected pending remote conflict");
      }
      expect(conflict.source).toBe("acme/skills");

      await confirmSkillConflict(conflict, callbacks).task();
      expect(installRequests.map((r) => r.overwriteConflicts)).toEqual([
        false,
        true,
      ]);
      expect(pendingConflictRef.current).toBeNull();
      expect(refreshCount).toBe(1);
      expect(toast.latestNotice()).toContain("React Audit");
    } finally {
      toast.dispose();
    }

    const closedDialogHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <RemoteSkillInstallDialog
          mode={null}
          onModeChange={() => {}}
          targetScopeLabel="Global"
          onClose={() => {}}
          onInstallDirectoryItem={() => {}}
          onInstallRepository={() => {}}
        />
      </I18nextProvider>,
    );
    expect(closedDialogHtml).toBe("");
  });

  test("allows dismissing RemoteSkillInstallDialog while busy and keeps Cancel enabled while disabling Submit", () => {
    let closeCalls = 0;
    const captured: {
      current: ReactElement<Record<string, unknown>> | null;
    } = { current: null };
    const dialogProps: Parameters<typeof RemoteSkillInstallDialog>[0] = {
      mode: "repository",
      onModeChange: () => {},
      targetScopeLabel: "Global",
      busy: true,
      onClose: () => {
        closeCalls += 1;
      },
      onInstallDirectoryItem: () => {},
      onInstallRepository: () => {},
    };
    renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CaptureRemoteDialog dialogProps={dialogProps} captured={captured} />
      </I18nextProvider>,
    );
    expect(captured.current).not.toBeNull();
    const onOpenChange = captured.current?.props.onOpenChange as
      | ((open: boolean) => void)
      | undefined;
    onOpenChange?.(false);
    expect(closeCalls).toBe(1);

    const cancelButton = findElementByTestId(
      captured.current,
      "remote-skill-repo-cancel",
    );
    const submitButton = findElementByTestId(
      captured.current,
      "remote-skill-repo-submit",
    );
    expect(cancelButton).not.toBeNull();
    expect(cancelButton?.props.disabled).toBeUndefined();
    expect(submitButton?.props.disabled).toBe(true);
  });

  test("renders unmanaged-canonical warning alongside sync conflicts in SkillUninstallDialog", async () => {
    await i18n.changeLanguage("en-US");
    const unmanagedSkill = makeCanonicalSkill({
      managedByPamu: false,
      syncConflicts: [
        {
          providerId: "claude",
          displayPath: ".claude/skills/deploy",
          reason: "locally_modified",
        },
      ],
    });
    const captured: {
      current: ReactElement<Record<string, unknown>> | null;
    } = { current: null };
    renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CaptureUninstallDialog skill={unmanagedSkill} captured={captured} />
      </I18nextProvider>,
    );
    const bodyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        {captured.current?.props.children as ReactNode}
      </I18nextProvider>,
    );
    expect(bodyHtml).toContain(
      'data-testid="skill-uninstall-unmanaged-warning"',
    );
    expect(bodyHtml).toContain('data-testid="skill-conflict-list"');
    expect(bodyHtml).toContain(".claude/skills/deploy");

    renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        <CaptureUninstallDialog
          skill={makeCanonicalSkill({ managedByPamu: true })}
          captured={captured}
        />
      </I18nextProvider>,
    );
    const managedCleanBodyHtml = renderToStaticMarkup(
      <I18nextProvider i18n={i18n}>
        {captured.current?.props.children as ReactNode}
      </I18nextProvider>,
    );
    expect(managedCleanBodyHtml).toBe("");
  });

  test("does not hold busy across OS file pickers and uses single-confirmation force for known unmanaged/conflicting uninstalls", async () => {
    let resolvePicker!: (path: string | null) => void;
    let resolveImport!: () => void;
    const uninstallCalls: UninstallSkillRequest[] = [];
    let forceConflictOnNextClean = false;

    installTestTransports({
      shell: {
        pickWorkspaceDirectory: () =>
          new Promise<string | null>((resolve) => {
            resolvePicker = resolve;
          }),
        pickSkillArchive: async () => {
          throw new Error("picker unavailable");
        },
      },
      agent: {
        importLocalSkill: async (req) => {
          await new Promise<void>((resolve) => {
            resolveImport = resolve;
          });
          return {
            status: "applied",
            skillSlug: "picked-skill",
            skillName: "picked-skill",
            scope: req.scope,
            canonicalPath: ".agents/skills/picked-skill",
            syncedTargets: [],
            conflicts: [],
          };
        },
        uninstallSkill: async (req) => {
          uninstallCalls.push(req);
          if (!req.force && forceConflictOnNextClean) {
            return {
              status: "conflict",
              skillSlug: req.skillSlug,
              scope: req.scope,
              trashedPath: null,
              removedTargets: [],
              skippedTargets: [],
              conflicts: [
                {
                  providerId: null,
                  displayPath: ".agents/skills/deploy",
                  reason: "locally_modified",
                },
              ],
            };
          }
          return {
            status: "applied",
            skillSlug: req.skillSlug,
            scope: req.scope,
            trashedPath: ".agents/skills/deploy",
            removedTargets: [],
            skippedTargets: [],
            conflicts: [],
          };
        },
      },
    });

    const toast = createToastCapture();
    const latest: { current: ReturnType<typeof useSkillManagement> | null } = {
      current: null,
    };
    const refresh = async () => {};

    try {
      await withHookHost(async (root) => {
        await act(async () => {
          root.render(
            createElement(
              I18nextProvider,
              { i18n },
              createElement(SkillManagementHarness, {
                selectedWorkspaceId: "ws-1",
                refresh,
                onChange: (value) => {
                  latest.current = value;
                },
              }),
            ),
          );
        });

        // 1. OS folder picker stays outside `runExclusive`, so `busy` remains false while picker is open.
        await act(async () => {
          latest.current?.importFromFolder();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(latest.current?.busy).toBe(false);

        await act(async () => {
          resolvePicker("/tmp/picked-skill");
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(latest.current?.busy).toBe(true);

        await act(async () => {
          resolveImport();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(latest.current?.busy).toBe(false);

        // 2. Archive picker rejection surfaces toast and never leaves `busy` stuck.
        await act(async () => {
          latest.current?.importFromArchive();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(latest.current?.busy).toBe(false);
        expect(toast.latestError()).toContain("picker unavailable");

        // 3. Unmanaged skill uninstall sends force=true in one confirmation (no second conflict dialog).
        await act(async () => {
          latest.current?.requestUninstall(
            makeCanonicalSkill({ managedByPamu: false, syncConflicts: [] }),
          );
        });
        await act(async () => {
          latest.current?.confirmPendingUninstall();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(uninstallCalls.at(-1)?.force).toBe(true);
        expect(latest.current?.pendingConflict).toBeNull();

        // 4. Managed skill with known syncConflicts also sends force=true in one confirmation.
        await act(async () => {
          latest.current?.requestUninstall(
            makeCanonicalSkill({
              managedByPamu: true,
              syncConflicts: [
                {
                  providerId: "claude",
                  displayPath: ".claude/skills/deploy",
                  reason: "locally_modified",
                },
              ],
            }),
          );
        });
        await act(async () => {
          latest.current?.confirmPendingUninstall();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(uninstallCalls.at(-1)?.force).toBe(true);
        expect(latest.current?.pendingConflict).toBeNull();

        // 5. Clean managed skill sends force=false and still escalates genuine TOCTOU disk edits.
        forceConflictOnNextClean = true;
        await act(async () => {
          latest.current?.requestUninstall(
            makeCanonicalSkill({ managedByPamu: true, syncConflicts: [] }),
          );
        });
        await act(async () => {
          latest.current?.confirmPendingUninstall();
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        });
        expect(uninstallCalls.at(-1)?.force).toBe(false);
        expect(latest.current?.pendingConflict?.kind).toBe("uninstall");
      });
    } finally {
      toast.dispose();
    }
  });
});

function CaptureRemoteDialog({
  dialogProps,
  captured,
}: {
  dialogProps: Parameters<typeof RemoteSkillInstallDialog>[0];
  captured: { current: ReactElement<Record<string, unknown>> | null };
}) {
  captured.current = RemoteSkillInstallDialog(dialogProps) as ReactElement<
    Record<string, unknown>
  >;
  return null;
}

function CaptureUninstallDialog({
  skill,
  captured,
}: {
  skill: SkillEntry;
  captured: { current: ReactElement<Record<string, unknown>> | null };
}) {
  captured.current = SkillUninstallDialog({
    skill,
    onClose: () => {},
    onConfirm: () => {},
  }) as ReactElement<Record<string, unknown>>;
  return null;
}
