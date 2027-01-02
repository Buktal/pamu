/**
 * Controller hook and pure mutation runners managing local folder/`.zip` skill imports,
 * cross-CLI re-syncs, content-hash conflict confirmation state, and OS Trash uninstalls.
 */
import type { SkillEntry, SkillManageScope } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  importLocalSkill,
  syncSkill,
  uninstallSkill,
} from "@/agent/extensions";
import { pickSkillArchive, pickWorkspaceDirectory } from "@/agent/shell";
import { appToast, type NoticeErrorKey } from "@/state";
import type { PendingSkillConflict } from "./SkillDialogs";
import {
  executeRemoteSkillInstall,
  useRemoteSkillInstallActions,
} from "./useRemoteSkillInstall";

export interface UseSkillManagementParams {
  selectedWorkspaceId: string | null;
  refresh: () => Promise<unknown>;
}

export interface SkillMutationCallbacks {
  refresh: () => Promise<unknown>;
  t: TFunction;
  setPendingConflict: (conflict: PendingSkillConflict | null) => void;
  setPendingUninstall: (skill: SkillEntry | null) => void;
}

// Resolves the canonical management scope and workspace ID for an existing discovered skill.
export function resolveSkillMutationTarget(skill: SkillEntry): {
  scope: SkillManageScope;
  workspaceId: string | null;
  skillSlug: string;
} | null {
  if (!skill.canonicalSlug || skill.scope === "provider_native") {
    return null;
  }
  if (skill.scope === "workspace") {
    if (!skill.workspaceId) return null;
    return {
      scope: "workspace",
      workspaceId: skill.workspaceId,
      skillSlug: skill.canonicalSlug,
    };
  }
  return {
    scope: "user_global",
    workspaceId: null,
    skillSlug: skill.canonicalSlug,
  };
}

// Executes one local skill import request, opening conflict confirmation when overwrite is needed.
export async function executeSkillImport(
  params: {
    sourcePath: string;
    scope: SkillManageScope;
    workspaceId: string | null;
    overwriteConflicts: boolean;
  },
  callbacks: SkillMutationCallbacks,
): Promise<void> {
  const result = await importLocalSkill({
    sourcePath: params.sourcePath,
    scope: params.scope,
    workspaceId: params.workspaceId,
    overwriteConflicts: params.overwriteConflicts,
  });
  if (result.status === "conflict") {
    callbacks.setPendingConflict({
      kind: "import",
      sourcePath: params.sourcePath,
      scope: params.scope,
      workspaceId: params.workspaceId,
      skillName: result.skillName,
      conflicts: result.conflicts,
    });
    return;
  }
  callbacks.setPendingConflict(null);
  await callbacks.refresh();
  appToast.success(
    callbacks.t("extensions.skills.importSuccess", { name: result.skillName }),
  );
}

// Executes one canonical skill sync request, opening conflict confirmation when targets diverge.
export async function executeSkillSync(
  params: {
    skillSlug: string;
    skillName: string;
    scope: SkillManageScope;
    workspaceId: string | null;
    overwriteConflicts: boolean;
  },
  callbacks: SkillMutationCallbacks,
): Promise<void> {
  const result = await syncSkill({
    scope: params.scope,
    workspaceId: params.workspaceId,
    skillSlug: params.skillSlug,
    overwriteConflicts: params.overwriteConflicts,
  });
  if (result.status === "conflict") {
    callbacks.setPendingConflict({
      kind: "sync",
      skillSlug: params.skillSlug,
      scope: params.scope,
      workspaceId: params.workspaceId,
      skillName: result.skillName || params.skillName,
      conflicts: result.conflicts,
    });
    return;
  }
  callbacks.setPendingConflict(null);
  await callbacks.refresh();
  appToast.success(
    callbacks.t("extensions.skills.syncSuccess", {
      name: result.skillName || params.skillName,
    }),
  );
}

// Executes one canonical skill uninstall request, escalating modified targets to conflict confirmation.
export async function executeSkillUninstall(
  params: {
    skillSlug: string;
    skillName: string;
    scope: SkillManageScope;
    workspaceId: string | null;
    force: boolean;
  },
  callbacks: SkillMutationCallbacks,
): Promise<void> {
  const result = await uninstallSkill({
    scope: params.scope,
    workspaceId: params.workspaceId,
    skillSlug: params.skillSlug,
    force: params.force,
  });
  if (result.status === "conflict") {
    callbacks.setPendingUninstall(null);
    callbacks.setPendingConflict({
      kind: "uninstall",
      skillSlug: params.skillSlug,
      scope: params.scope,
      workspaceId: params.workspaceId,
      skillName: params.skillName,
      conflicts: result.conflicts,
    });
    return;
  }
  callbacks.setPendingUninstall(null);
  callbacks.setPendingConflict(null);
  await callbacks.refresh();
  appToast.success(
    callbacks.t("extensions.skills.uninstallSuccess", {
      name: params.skillName,
    }),
  );
}

// Dispatches confirmation for a pending import, sync, or uninstall conflict prompt.
export function confirmSkillConflict(
  conflict: PendingSkillConflict,
  callbacks: SkillMutationCallbacks,
): { task: () => Promise<void>; fallbackErrorKey: NoticeErrorKey } {
  if (conflict.kind === "import") {
    return {
      task: () =>
        executeSkillImport(
          {
            sourcePath: conflict.sourcePath,
            scope: conflict.scope,
            workspaceId: conflict.workspaceId,
            overwriteConflicts: true,
          },
          callbacks,
        ),
      fallbackErrorKey: "errors.importSkillFailed",
    };
  }
  if (conflict.kind === "remote") {
    return {
      task: () =>
        executeRemoteSkillInstall(
          {
            source: conflict.source,
            gitRef: conflict.gitRef,
            subpath: conflict.subpath,
            skillId: conflict.skillId,
            scope: conflict.scope,
            workspaceId: conflict.workspaceId,
            overwriteConflicts: true,
          },
          callbacks,
        ),
      fallbackErrorKey: "errors.installRemoteSkillFailed",
    };
  }
  if (conflict.kind === "sync") {
    return {
      task: () =>
        executeSkillSync(
          {
            skillSlug: conflict.skillSlug,
            skillName: conflict.skillName,
            scope: conflict.scope,
            workspaceId: conflict.workspaceId,
            overwriteConflicts: true,
          },
          callbacks,
        ),
      fallbackErrorKey: "errors.syncSkillFailed",
    };
  }
  return {
    task: () =>
      executeSkillUninstall(
        {
          skillSlug: conflict.skillSlug,
          skillName: conflict.skillName,
          scope: conflict.scope,
          workspaceId: conflict.workspaceId,
          force: true,
        },
        callbacks,
      ),
    fallbackErrorKey: "errors.uninstallSkillFailed",
  };
}

// Opens the OS picker outside the mutation lock, then runs the exclusive local skill import.
async function pickAndImportLocalSkill(params: {
  sourceKind: "folder" | "archive";
  workspaceId: string | null;
  isBusy: () => boolean;
  runExclusive: (
    task: () => Promise<void>,
    fallbackErrorKey: NoticeErrorKey,
  ) => Promise<void>;
  callbacks: SkillMutationCallbacks;
}): Promise<void> {
  if (params.isBusy()) return;
  const scope: SkillManageScope = params.workspaceId
    ? "workspace"
    : "user_global";
  let picked: string | null;
  try {
    picked =
      params.sourceKind === "folder"
        ? await pickWorkspaceDirectory()
        : await pickSkillArchive();
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.importSkillFailed");
    return;
  }
  if (!picked) return;
  await params.runExclusive(
    () =>
      executeSkillImport(
        {
          sourcePath: picked,
          scope,
          workspaceId: params.workspaceId,
          overwriteConflicts: false,
        },
        params.callbacks,
      ),
    "errors.importSkillFailed",
  );
}

// Serializes async skill mutations so concurrent IPC requests cannot interleave.
function useExclusiveSkillRunner() {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const runExclusive = useCallback(
    async (task: () => Promise<void>, fallbackErrorKey: NoticeErrorKey) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        await task();
      } catch (error) {
        appToast.errorFromUnknown(error, fallbackErrorKey);
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [],
  );

  return { busy, busyRef, runExclusive };
}

// Coordinates serialized local skill import, sync, conflict resolution, and OS Trash uninstall flows.
export function useSkillManagement({
  selectedWorkspaceId,
  refresh,
}: UseSkillManagementParams) {
  const { t } = useTranslation();
  const { busy, busyRef, runExclusive } = useExclusiveSkillRunner();
  const [pendingConflict, setPendingConflict] =
    useState<PendingSkillConflict | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<SkillEntry | null>(
    null,
  );

  const callbacks: SkillMutationCallbacks = {
    refresh,
    t,
    setPendingConflict,
    setPendingUninstall,
  };

  const importFromSource = (sourceKind: "folder" | "archive") => {
    void pickAndImportLocalSkill({
      sourceKind,
      workspaceId: selectedWorkspaceId,
      isBusy: () => busyRef.current,
      runExclusive,
      callbacks,
    });
  };

  const syncCanonicalSkill = (skill: SkillEntry) => {
    const target = resolveSkillMutationTarget(skill);
    if (!target) return;
    void runExclusive(
      () =>
        executeSkillSync(
          { ...target, skillName: skill.name, overwriteConflicts: false },
          callbacks,
        ),
      "errors.syncSkillFailed",
    );
  };

  const confirmPendingUninstall = () => {
    const skill = pendingUninstall;
    if (!skill) return;
    const target = resolveSkillMutationTarget(skill);
    if (!target) {
      setPendingUninstall(null);
      return;
    }
    const force = skill.syncConflicts.length > 0 || !skill.managedByPamu;
    void runExclusive(
      () =>
        executeSkillUninstall(
          { ...target, skillName: skill.name, force },
          callbacks,
        ),
      "errors.uninstallSkillFailed",
    );
  };

  const confirmPendingConflict = () => {
    if (!pendingConflict) return;
    const { task, fallbackErrorKey } = confirmSkillConflict(
      pendingConflict,
      callbacks,
    );
    void runExclusive(task, fallbackErrorKey);
  };

  const remoteActions = useRemoteSkillInstallActions({
    selectedWorkspaceId,
    runExclusive,
    callbacks,
  });

  return {
    busy,
    pendingConflict,
    pendingUninstall,
    ...remoteActions,
    importFromFolder: () => importFromSource("folder"),
    importFromArchive: () => importFromSource("archive"),
    syncCanonicalSkill,
    requestUninstall: setPendingUninstall,
    confirmPendingUninstall,
    dismissUninstall: () => setPendingUninstall(null),
    confirmPendingConflict,
    dismissConflict: () => setPendingConflict(null),
  };
}
