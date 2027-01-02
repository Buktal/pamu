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
} from "@/features/extensions/skills/useSkillManagement";
import i18n from "@/i18n";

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
});
