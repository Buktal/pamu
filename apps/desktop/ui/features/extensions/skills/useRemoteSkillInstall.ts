/**
 * Controller hooks and pure mutation runners for remote skill discovery (`skills.sh`) and
 * public GitHub/GitLab archive installation into canonical `.agents/skills`.
 */
import type { RemoteSkillCatalogItem, SkillManageScope } from "@pamu/contracts";
import type { TFunction } from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";
import { installRemoteSkill, searchRemoteSkills } from "@/agent/extensions";
import { extractErrorMessage } from "@/i18n";
import { appToast, type NoticeErrorKey } from "@/state";
import type { PendingSkillConflict } from "./SkillDialogs";

export type RemoteSkillInstallMode = "directory" | "repository";

export interface RemoteSkillRepoInput {
  source: string;
  gitRef: string | null;
  subpath: string | null;
}

export interface RemoteSkillInstallCallbacks {
  refresh: () => Promise<unknown>;
  t: TFunction;
  setPendingConflict: (conflict: PendingSkillConflict | null) => void;
  onAppliedOrConflict?: () => void;
}

// Formats an optional `skills.sh` install counter into compact human-readable notation.
export function formatSkillInstallCount(installs: number): string {
  if (installs >= 1_000_000) {
    return `${(installs / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  }
  if (installs >= 1_000) {
    return `${(installs / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(installs);
}

// Executes one remote repository/directory skill install, escalating overwrite conflicts cleanly.
export async function executeRemoteSkillInstall(
  params: {
    source: string;
    gitRef?: string | null;
    subpath?: string | null;
    skillId?: string | null;
    scope: SkillManageScope;
    workspaceId: string | null;
    overwriteConflicts: boolean;
  },
  callbacks: RemoteSkillInstallCallbacks,
): Promise<void> {
  const result = await installRemoteSkill({
    source: params.source,
    gitRef: params.gitRef ?? null,
    subpath: params.subpath ?? null,
    skillId: params.skillId ?? null,
    scope: params.scope,
    workspaceId: params.workspaceId,
    overwriteConflicts: params.overwriteConflicts,
  });
  if (result.status === "conflict") {
    callbacks.onAppliedOrConflict?.();
    callbacks.setPendingConflict({
      kind: "remote",
      source: params.source,
      gitRef: params.gitRef ?? null,
      subpath: params.subpath ?? null,
      skillId: params.skillId ?? null,
      scope: params.scope,
      workspaceId: params.workspaceId,
      skillName: result.skillName,
      conflicts: result.conflicts,
    });
    return;
  }
  callbacks.setPendingConflict(null);
  callbacks.onAppliedOrConflict?.();
  await callbacks.refresh();
  appToast.success(
    callbacks.t("extensions.skills.importSuccess", { name: result.skillName }),
  );
}

// Manages sequence-guarded `skills.sh` directory searches for `RemoteSkillInstallDialog`.
export function useRemoteSkillSearch(open: boolean, t: TFunction) {
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [items, setItems] = useState<RemoteSkillCatalogItem[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [hasSearched, setHasSearched] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      requestSeqRef.current += 1;
      setSearching(false);
      setErrorMessage(null);
    }
  }, [open]);

  const runSearch = useCallback(
    async (rawQuery?: string) => {
      const trimmed = (rawQuery ?? query).trim();
      if (!trimmed) {
        requestSeqRef.current += 1;
        setItems([]);
        setTruncated(false);
        setHasSearched(false);
        setErrorMessage(null);
        setSearching(false);
        return;
      }
      const seq = requestSeqRef.current + 1;
      requestSeqRef.current = seq;
      setSearching(true);
      setErrorMessage(null);
      try {
        const result = await searchRemoteSkills({ query: trimmed });
        if (requestSeqRef.current !== seq) return;
        setItems(result.items);
        setTruncated(result.truncated);
        setHasSearched(true);
      } catch (error) {
        if (requestSeqRef.current !== seq) return;
        setItems([]);
        setTruncated(false);
        setHasSearched(true);
        setErrorMessage(
          extractErrorMessage(error) ?? t("errors.searchRemoteSkillsFailed"),
        );
      } finally {
        if (requestSeqRef.current === seq) {
          setSearching(false);
        }
      }
    },
    [query, t],
  );

  const clearSearch = useCallback(() => {
    requestSeqRef.current += 1;
    setQuery("");
    setItems([]);
    setTruncated(false);
    setHasSearched(false);
    setErrorMessage(null);
    setSearching(false);
  }, []);

  return {
    query,
    setQuery,
    searching,
    items,
    truncated,
    hasSearched,
    errorMessage,
    runSearch,
    clearSearch,
  };
}

// Manages the flat GitHub/GitLab repository URL, optional ref, and optional subpath form state.
export function useRemoteSkillRepoForm(open: boolean) {
  const [source, setSource] = useState("");
  const [gitRef, setGitRef] = useState("");
  const [subpath, setSubpath] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setSource("");
      setGitRef("");
      setSubpath("");
      setValidationError(null);
    }
  }, [open]);

  const updateSource = useCallback((next: string) => {
    setSource(next);
    setValidationError(null);
  }, []);

  return {
    source,
    setSource: updateSource,
    gitRef,
    setGitRef,
    subpath,
    setSubpath,
    validationError,
    setValidationError,
  };
}

// Manages remote install dialog visibility and serialized directory/repository install actions.
export function useRemoteSkillInstallActions(params: {
  selectedWorkspaceId: string | null;
  runExclusive: (
    task: () => Promise<void>,
    fallbackErrorKey: NoticeErrorKey,
  ) => Promise<void>;
  callbacks: RemoteSkillInstallCallbacks;
}) {
  const [remoteDialogMode, setRemoteDialogMode] =
    useState<RemoteSkillInstallMode | null>(null);
  const [installingRemoteKey, setInstallingRemoteKey] = useState<string | null>(
    null,
  );
  const { selectedWorkspaceId, runExclusive, callbacks } = params;
  const scope: SkillManageScope = selectedWorkspaceId
    ? "workspace"
    : "user_global";

  const installFromDirectoryItem = (item: RemoteSkillCatalogItem) => {
    void runExclusive(async () => {
      setInstallingRemoteKey(item.id);
      try {
        await executeRemoteSkillInstall(
          {
            source: item.source,
            subpath: item.subpath,
            skillId: item.skillId,
            scope,
            workspaceId: selectedWorkspaceId,
            overwriteConflicts: false,
          },
          {
            ...callbacks,
            onAppliedOrConflict: () => setRemoteDialogMode(null),
          },
        );
      } finally {
        setInstallingRemoteKey(null);
      }
    }, "errors.installRemoteSkillFailed");
  };

  const installFromRepository = (input: RemoteSkillRepoInput) => {
    void runExclusive(
      () =>
        executeRemoteSkillInstall(
          {
            source: input.source,
            gitRef: input.gitRef,
            subpath: input.subpath,
            scope,
            workspaceId: selectedWorkspaceId,
            overwriteConflicts: false,
          },
          {
            ...callbacks,
            onAppliedOrConflict: () => setRemoteDialogMode(null),
          },
        ),
      "errors.installRemoteSkillFailed",
    );
  };

  return {
    remoteDialogMode,
    installingRemoteKey,
    openRemoteInstall: setRemoteDialogMode,
    closeRemoteInstall: () => setRemoteDialogMode(null),
    installFromDirectoryItem,
    installFromRepository,
  };
}
