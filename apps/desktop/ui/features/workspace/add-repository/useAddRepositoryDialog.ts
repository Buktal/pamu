/** Headless controller hook managing GitHub repository listing, URL cloning, progress, and local folder open. */
import type {
  GitCloneFailureKind,
  GitCloneProgressEvent,
  GitHubRepositoryItem,
  GitHubRepositoryListResult,
} from "@pamu/contracts";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelGitClone,
  cloneGitRepository,
  listGitHubRepositories,
} from "@/agent/client";
import { pickWorkspaceDirectory } from "@/agent/shell";
import {
  openWorkspaceWithPicker,
  registerWorkspaceWithTrust,
} from "@/features/workspace/workspaceCommands";
import type { AddRepositoryTab } from "./addRepositoryStore";
import {
  deriveFolderNameFromUrl,
  isValidCloneUrl,
  isValidFolderName,
  joinCloneTargetPath,
  parseCloneProgressPercent,
} from "./cloneUrlUtils";

export const GITHUB_REPOS_QUERY_KEY = ["github", "repositories"] as const;
const MAX_PROGRESS_LINES = 6;

export interface ActiveCloneState {
  status: "idle" | "running" | "cancelling" | "failed" | "cancelled";
  operationId: string | null;
  progressPercent: number | null;
  latestLine: string | null;
  lines: string[];
  failureKind: GitCloneFailureKind | null;
  errorMessage: string | null;
}

const INITIAL_CLONE_STATE: ActiveCloneState = {
  status: "idle",
  operationId: null,
  progressPercent: null,
  latestLine: null,
  lines: [],
  failureKind: null,
  errorMessage: null,
};

export interface UseAddRepositoryDialogParams {
  open: boolean;
  initialTab: AddRepositoryTab;
  onClose: () => void;
  initialGitHubData?: GitHubRepositoryListResult | null;
}

export interface AddRepositoryDialogController {
  activeTab: AddRepositoryTab;
  setActiveTab: (tab: AddRepositoryTab) => void;
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  githubResult: GitHubRepositoryListResult | null;
  githubLoading: boolean;
  refreshGitHubRepos: () => void;
  filteredRepositories: GitHubRepositoryItem[];
  selectedRepoFullName: string | null;
  selectedRepo: GitHubRepositoryItem | null;
  selectRepo: (repo: GitHubRepositoryItem) => void;
  cloneUrl: string;
  setCloneUrl: (url: string) => void;
  parentDirectory: string;
  setParentDirectory: (dir: string) => void;
  folderName: string;
  setFolderName: (name: string) => void;
  browseParentDirectory: () => Promise<void>;
  targetPathPreview: string;
  urlError: boolean;
  folderNameError: boolean;
  canStartClone: boolean;
  cloneState: ActiveCloneState;
  startClone: () => Promise<void>;
  cancelActiveClone: () => Promise<void>;
  resetCloneError: () => void;
  localOpening: boolean;
  openLocalFolder: () => Promise<void>;
  handleRequestClose: () => void;
}

// Filters GitHub repository items locally by name, owner, or description for responsive typing.
function filterRepositories(
  repos: readonly GitHubRepositoryItem[],
  query: string,
): GitHubRepositoryItem[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...repos];
  return repos.filter(
    (repo) =>
      repo.fullName.toLowerCase().includes(needle) ||
      repo.name.toLowerCase().includes(needle) ||
      repo.owner.toLowerCase().includes(needle) ||
      (repo.description?.toLowerCase().includes(needle) ?? false),
  );
}

interface UseCloneExecutionParams {
  mountedRef: React.RefObject<boolean>;
  canStartClone: boolean;
  effectiveUrl: string;
  parentDirectory: string;
  effectiveFolderName: string;
  onClose: () => void;
}

// Owns cancellable `git clone` execution, progress streaming, and post-clone workspace registration.
function useCloneExecution({
  mountedRef,
  canStartClone,
  effectiveUrl,
  parentDirectory,
  effectiveFolderName,
  onClose,
}: UseCloneExecutionParams) {
  const [cloneState, setCloneState] =
    useState<ActiveCloneState>(INITIAL_CLONE_STATE);

  const startClone = useCallback(async () => {
    if (!canStartClone) return;
    const operationId = crypto.randomUUID();
    setCloneState({
      status: "running",
      operationId,
      progressPercent: null,
      latestLine: null,
      lines: [],
      failureKind: null,
      errorMessage: null,
    });
    try {
      const result = await cloneGitRepository(
        {
          remoteUrl: effectiveUrl,
          parentDirectory: parentDirectory.trim(),
          folderName: effectiveFolderName,
          operationId,
        },
        {
          onProgress: (event: GitCloneProgressEvent) => {
            if (!mountedRef.current) return;
            const parsedPercent = parseCloneProgressPercent(event.line);
            setCloneState((prev) => {
              if (prev.operationId !== event.operationId) return prev;
              const nextLines = [...prev.lines, event.line].slice(
                -MAX_PROGRESS_LINES,
              );
              return {
                ...prev,
                progressPercent: parsedPercent ?? prev.progressPercent,
                latestLine: event.line,
                lines: nextLines,
              };
            });
          },
        },
      );
      if (!mountedRef.current) return;
      if (result.status === "ok" && result.targetPath) {
        setCloneState(INITIAL_CLONE_STATE);
        onClose();
        await registerWorkspaceWithTrust(result.targetPath);
        return;
      }
      if (result.status === "cancelled") {
        setCloneState((prev) => ({
          ...prev,
          status: "cancelled",
          operationId: null,
        }));
        return;
      }
      setCloneState((prev) => ({
        ...prev,
        status: "failed",
        operationId: null,
        failureKind: result.failureKind,
        errorMessage: result.message ?? result.outputExcerpt,
      }));
    } catch (error) {
      if (!mountedRef.current) return;
      setCloneState((prev) => ({
        ...prev,
        status: "failed",
        operationId: null,
        failureKind: "unknown",
        errorMessage:
          error instanceof Error ? error.message : String(error ?? ""),
      }));
    }
  }, [
    canStartClone,
    effectiveFolderName,
    effectiveUrl,
    mountedRef,
    onClose,
    parentDirectory,
  ]);

  const cancelActiveClone = useCallback(async () => {
    const opId = cloneState.operationId;
    if (!opId) return;
    setCloneState((prev) => ({ ...prev, status: "cancelling" }));
    try {
      await cancelGitClone(opId);
    } catch {
      // Best-effort cancellation; clone promise resolution will settle UI state.
    }
  }, [cloneState.operationId]);

  const resetCloneError = useCallback(() => {
    setCloneState(INITIAL_CLONE_STATE);
  }, []);

  const resetIfIdle = useCallback(() => {
    setCloneState((prev) =>
      prev.status === "running" || prev.status === "cancelling"
        ? prev
        : INITIAL_CLONE_STATE,
    );
  }, []);

  return {
    cloneState,
    setCloneState,
    startClone,
    cancelActiveClone,
    resetCloneError,
    resetIfIdle,
  };
}

// Owns GitHub repository query, search filtering, selection, and default clone destination seeding.
function useGitHubRepoDiscovery(
  open: boolean,
  initialGitHubData: GitHubRepositoryListResult | null | undefined,
  parentDirectory: string,
  setParentDirectory: (dir: string) => void,
) {
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedRepoFullName, setSelectedRepoFullName] = useState<
    string | null
  >(null);

  const githubQuery = useQuery({
    queryKey: GITHUB_REPOS_QUERY_KEY,
    queryFn: () => listGitHubRepositories({ query: null, limit: 50 }),
    enabled: open && initialGitHubData === undefined,
    initialData: initialGitHubData ?? undefined,
    staleTime: 60_000,
    retry: false,
  });

  const githubResult = initialGitHubData ?? githubQuery.data ?? null;

  useEffect(() => {
    if (!parentDirectory && githubResult?.defaultCloneDirectory) {
      setParentDirectory(githubResult.defaultCloneDirectory);
    }
  }, [
    parentDirectory,
    githubResult?.defaultCloneDirectory,
    setParentDirectory,
  ]);

  const filteredRepositories = useMemo(
    () => filterRepositories(githubResult?.repositories ?? [], searchQuery),
    [githubResult?.repositories, searchQuery],
  );

  const selectedRepo = useMemo(
    () =>
      githubResult?.repositories.find(
        (repo) => repo.fullName === selectedRepoFullName,
      ) ?? null,
    [githubResult?.repositories, selectedRepoFullName],
  );

  const refreshGitHubRepos = useCallback(() => {
    void githubQuery.refetch();
  }, [githubQuery]);

  return {
    searchQuery,
    setSearchQuery,
    selectedRepoFullName,
    setSelectedRepoFullName,
    githubResult,
    githubLoading: githubQuery.isFetching,
    refreshGitHubRepos,
    filteredRepositories,
    selectedRepo,
  };
}

// Owns clone URL, destination parent directory, folder name, and native directory picker state.
function useCloneFormState(
  initialParentDirectory: string,
  mountedRef: React.RefObject<boolean>,
) {
  const [cloneUrl, setCloneUrlState] = useState("");
  const [parentDirectory, setParentDirectory] = useState(
    initialParentDirectory,
  );
  const [folderName, setFolderNameState] = useState("");
  const [folderNameEdited, setFolderNameEdited] = useState(false);

  const setCloneUrl = useCallback(
    (nextUrl: string) => {
      setCloneUrlState(nextUrl);
      if (!folderNameEdited) {
        setFolderNameState(deriveFolderNameFromUrl(nextUrl));
      }
    },
    [folderNameEdited],
  );

  const setFolderName = useCallback((nextName: string) => {
    setFolderNameEdited(nextName.trim().length > 0);
    setFolderNameState(nextName);
  }, []);

  const browseParentDirectory = useCallback(async () => {
    const picked = await pickWorkspaceDirectory();
    if (picked && mountedRef.current) setParentDirectory(picked);
  }, [mountedRef]);

  const resetForm = useCallback(() => {
    setCloneUrlState("");
    setFolderNameState("");
    setFolderNameEdited(false);
  }, []);

  return {
    cloneUrl,
    setCloneUrl,
    parentDirectory,
    setParentDirectory,
    folderName,
    setFolderName,
    browseParentDirectory,
    resetForm,
  };
}

// Computes the effective remote URL, folder name, preview path, and validation flags for the active tab.
function deriveCloneInputs(
  activeTab: AddRepositoryTab,
  selectedRepo: GitHubRepositoryItem | null,
  cloneUrl: string,
  parentDirectory: string,
  folderName: string,
) {
  const effectiveUrl =
    activeTab === "github" ? (selectedRepo?.url ?? "") : cloneUrl.trim();
  const effectiveFolderName =
    activeTab === "github" ? (selectedRepo?.name ?? "") : folderName.trim();
  const targetPathPreview = joinCloneTargetPath(
    parentDirectory,
    effectiveFolderName,
  );
  const urlError =
    activeTab === "url" &&
    cloneUrl.trim().length > 0 &&
    !isValidCloneUrl(cloneUrl);
  const folderNameError =
    activeTab === "url" &&
    folderName.trim().length > 0 &&
    !isValidFolderName(folderName);
  const cloneCanStartBase =
    parentDirectory.trim().length > 0 &&
    effectiveUrl.length > 0 &&
    effectiveFolderName.length > 0 &&
    isValidCloneUrl(effectiveUrl) &&
    isValidFolderName(effectiveFolderName);
  return {
    effectiveUrl,
    effectiveFolderName,
    targetPathPreview,
    urlError,
    folderNameError,
    cloneCanStartBase,
  };
}

// Manages the unified Add Repository modal state, GitHub CLI query, cancellable clone stream, and registration.
export function useAddRepositoryDialog({
  open,
  initialTab,
  onClose,
  initialGitHubData,
}: UseAddRepositoryDialogParams): AddRepositoryDialogController {
  const [activeTab, setActiveTabState] = useState<AddRepositoryTab>(initialTab);
  const [localOpening, setLocalOpening] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const form = useCloneFormState(
    initialGitHubData?.defaultCloneDirectory ?? "",
    mountedRef,
  );
  const github = useGitHubRepoDiscovery(
    open,
    initialGitHubData,
    form.parentDirectory,
    form.setParentDirectory,
  );
  const derived = deriveCloneInputs(
    activeTab,
    github.selectedRepo,
    form.cloneUrl,
    form.parentDirectory,
    form.folderName,
  );

  const clone = useCloneExecution({
    mountedRef,
    canStartClone: derived.cloneCanStartBase,
    effectiveUrl: derived.effectiveUrl,
    parentDirectory: form.parentDirectory,
    effectiveFolderName: derived.effectiveFolderName,
    onClose,
  });

  const isCloning =
    clone.cloneState.status === "running" ||
    clone.cloneState.status === "cancelling";

  useEffect(() => {
    if (!open) return;
    setActiveTabState(initialTab);
    clone.setCloneState(INITIAL_CLONE_STATE);
    github.setSearchQuery("");
    github.setSelectedRepoFullName(null);
    form.resetForm();
  }, [
    open,
    initialTab,
    clone.setCloneState,
    github.setSearchQuery,
    github.setSelectedRepoFullName,
    form.resetForm,
  ]);

  const setActiveTab = useCallback(
    (tab: AddRepositoryTab) => {
      setActiveTabState(tab);
      clone.resetIfIdle();
    },
    [clone.resetIfIdle],
  );

  const selectRepo = useCallback(
    (repo: GitHubRepositoryItem) => {
      github.setSelectedRepoFullName(repo.fullName);
      clone.resetIfIdle();
    },
    [github.setSelectedRepoFullName, clone.resetIfIdle],
  );

  const openLocalFolder = useCallback(async () => {
    if (localOpening) return;
    setLocalOpening(true);
    try {
      const registered = await openWorkspaceWithPicker();
      if (registered && mountedRef.current) onClose();
    } finally {
      if (mountedRef.current) setLocalOpening(false);
    }
  }, [localOpening, onClose]);

  const handleRequestClose = useCallback(() => {
    if (!isCloning) onClose();
  }, [isCloning, onClose]);

  return {
    activeTab,
    setActiveTab,
    ...github,
    selectRepo,
    ...form,
    targetPathPreview: derived.targetPathPreview,
    urlError: derived.urlError,
    folderNameError: derived.folderNameError,
    canStartClone: !isCloning && derived.cloneCanStartBase,
    cloneState: clone.cloneState,
    startClone: clone.startClone,
    cancelActiveClone: clone.cancelActiveClone,
    resetCloneError: clone.resetCloneError,
    localOpening,
    openLocalFolder,
    handleRequestClose,
  };
}
