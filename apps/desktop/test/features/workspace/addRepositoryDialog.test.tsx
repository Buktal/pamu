/**
 * Unit, SSR render, and IPC coverage tests for the Unified Add Repository modal,
 * URL/path helpers, onboarding repository step, and the 3 new Tauri IPC commands
 * (`agent_git_clone_repository`, `agent_git_cancel_clone`, `agent_list_github_repositories`).
 */

import { afterEach, describe, expect, test } from "bun:test";
import type {
  GitCloneRepositoryResult,
  GitHubRepositoryListResult,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { installFakeTauriBridge } from "#test/support/fakeTauriBridge";
import {
  cancelGitClone,
  cloneGitRepository,
  listGitHubRepositories,
} from "@/agent/client";
import { Dialog } from "@/components/ui/dialog";
import { OnboardingRepositoryCard } from "@/features/providers/OnboardingRepositoryCard";
import {
  type ActiveCloneState,
  AddRepositoryDialogBody,
  type AddRepositoryDialogController,
  cloneFailureTranslationKey,
  deriveFolderNameFromUrl,
  isValidCloneUrl,
  isValidFolderName,
  joinCloneTargetPath,
  openAddRepositoryDialog,
  parseCloneProgressPercent,
  useAddRepositoryStore,
} from "@/features/workspace/add-repository";
import i18n from "@/i18n";

const SAMPLE_GITHUB_RESULT: GitHubRepositoryListResult = {
  status: "ready",
  accountLogin: "octocat",
  defaultCloneDirectory: "/Users/octocat/Projects",
  repositories: [
    {
      fullName: "octocat/pamu",
      name: "pamu",
      owner: "octocat",
      description: "Multi-agent desktop workspace",
      url: "https://github.com/octocat/pamu",
      sshUrl: "git@github.com:octocat/pamu.git",
      visibility: "public",
      isPrivate: false,
      defaultBranch: "main",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      fullName: "octocat/private-core",
      name: "private-core",
      owner: "octocat",
      description: "Internal core services",
      url: "https://github.com/octocat/private-core",
      sshUrl: "git@github.com:octocat/private-core.git",
      visibility: "private",
      isPrivate: true,
      defaultBranch: "main",
      updatedAt: "2026-01-02T00:00:00Z",
    },
  ],
  errorMessage: null,
};

function makeController(
  overrides: Partial<AddRepositoryDialogController> = {},
): AddRepositoryDialogController {
  const idleClone: ActiveCloneState = {
    status: "idle",
    operationId: null,
    progressPercent: null,
    latestLine: null,
    lines: [],
    failureKind: null,
    errorMessage: null,
  };
  return {
    activeTab: "github",
    setActiveTab: () => {},
    searchQuery: "",
    setSearchQuery: () => {},
    githubResult: SAMPLE_GITHUB_RESULT,
    githubLoading: false,
    refreshGitHubRepos: () => {},
    filteredRepositories: SAMPLE_GITHUB_RESULT.repositories,
    selectedRepoFullName: "octocat/pamu",
    selectedRepo: SAMPLE_GITHUB_RESULT.repositories[0] ?? null,
    selectRepo: () => {},
    cloneUrl: "",
    setCloneUrl: () => {},
    parentDirectory: "/Users/octocat/Projects",
    setParentDirectory: () => {},
    folderName: "pamu",
    setFolderName: () => {},
    browseParentDirectory: async () => {},
    targetPathPreview: "/Users/octocat/Projects/pamu",
    urlError: false,
    folderNameError: false,
    canStartClone: true,
    cloneState: idleClone,
    startClone: async () => {},
    cancelActiveClone: async () => {},
    resetCloneError: () => {},
    localOpening: false,
    openLocalFolder: async () => {},
    handleRequestClose: () => {},
    ...overrides,
  };
}

function renderWithI18n(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>{node}</I18nextProvider>,
  );
}

describe("cloneUrlUtils", () => {
  test("validates HTTPS, SSH, Git, and SCP URLs while rejecting flags and whitespace", () => {
    expect(isValidCloneUrl("https://github.com/Buktal/pamu.git")).toBe(true);
    expect(isValidCloneUrl("ssh://git@github.com/Buktal/pamu.git")).toBe(true);
    expect(isValidCloneUrl("git@github.com:Buktal/pamu.git")).toBe(true);
    expect(isValidCloneUrl("--upload-pack=sh")).toBe(false);
    expect(isValidCloneUrl("not a url")).toBe(false);
    expect(isValidCloneUrl("")).toBe(false);
  });

  test("derives folder names and joins paths cleanly", () => {
    expect(deriveFolderNameFromUrl("https://github.com/Buktal/pamu.git")).toBe(
      "pamu",
    );
    expect(deriveFolderNameFromUrl("git@github.com:Buktal/pamu/")).toBe("pamu");
    expect(isValidFolderName("pamu")).toBe(true);
    expect(isValidFolderName("../escape")).toBe(false);
    expect(isValidFolderName("nested/name")).toBe(false);
    expect(joinCloneTargetPath("/Users/dev/Projects/", "pamu")).toBe(
      "/Users/dev/Projects/pamu",
    );
    expect(joinCloneTargetPath("C:\\Users\\dev\\Projects\\", "pamu")).toBe(
      "C:\\Users\\dev\\Projects\\pamu",
    );
  });

  test("parses progress percentages and maps failure kinds to translation keys", () => {
    expect(parseCloneProgressPercent("Receiving objects:  42% (21/50)")).toBe(
      42,
    );
    expect(parseCloneProgressPercent("Cloning into 'pamu'...")).toBeNull();
    expect(cloneFailureTranslationKey("target_not_empty")).toBe(
      "addRepository.failureTargetNotEmpty",
    );
    expect(cloneFailureTranslationKey("auth_failed")).toBe(
      "addRepository.failureAuthFailed",
    );
    expect(cloneFailureTranslationKey(null)).toBe(
      "addRepository.failureFailed",
    );
  });
});

describe("useAddRepositoryStore", () => {
  afterEach(() => {
    useAddRepositoryStore.getState().closeAddRepositoryDialog();
  });

  test("opens on requested tab and closes cleanly", () => {
    expect(useAddRepositoryStore.getState().open).toBe(false);
    openAddRepositoryDialog("url");
    expect(useAddRepositoryStore.getState().open).toBe(true);
    expect(useAddRepositoryStore.getState().initialTab).toBe("url");
    useAddRepositoryStore.getState().closeAddRepositoryDialog();
    expect(useAddRepositoryStore.getState().open).toBe(false);
  });
});

describe("AddRepositoryDialogBody", () => {
  test("renders GitHub tab with repositories, visibility badges, and destination preview", () => {
    const html = renderWithI18n(
      <Dialog open>
        <AddRepositoryDialogBody controller={makeController()} />
      </Dialog>,
    );
    expect(html).toContain("add-repo-github-panel");
    expect(html).toContain("octocat/pamu");
    expect(html).toContain("octocat/private-core");
    expect(html).toContain("/Users/octocat/Projects/pamu");
    expect(html).toContain("add-repo-clone-submit");
  });

  test("renders non-blocking unauthenticated GitHub CLI guidance", () => {
    const html = renderWithI18n(
      <Dialog open>
        <AddRepositoryDialogBody
          controller={makeController({
            githubResult: {
              status: "gh_unauthenticated",
              accountLogin: null,
              defaultCloneDirectory: "/Users/octocat/Projects",
              repositories: [],
              errorMessage: null,
            },
            filteredRepositories: [],
            selectedRepoFullName: null,
            selectedRepo: null,
            canStartClone: false,
          })}
        />
      </Dialog>,
    );
    expect(html).toContain("add-repo-github-status-gh_unauthenticated");
    expect(html).toContain("gh auth login");
  });

  test("renders Clone URL tab with URL, destination, folder name, and progress/cancel controls", () => {
    const html = renderWithI18n(
      <Dialog open>
        <AddRepositoryDialogBody
          controller={makeController({
            activeTab: "url",
            cloneUrl: "https://github.com/Buktal/pamu.git",
            cloneState: {
              status: "running",
              operationId: "op-123",
              progressPercent: 65,
              latestLine: "Receiving objects: 65% (13/20)",
              lines: [
                "Cloning into 'pamu'...",
                "Receiving objects: 65% (13/20)",
              ],
              failureKind: null,
              errorMessage: null,
            },
          })}
        />
      </Dialog>,
    );
    expect(html).toContain("add-repo-url-panel");
    expect(html).toContain("add-repo-clone-progress");
    expect(html).toContain("65%");
    expect(html).toContain("add-repo-cancel-clone");
  });

  test("renders Local Folder tab and onboarding repository card", () => {
    const localHtml = renderWithI18n(
      <Dialog open>
        <AddRepositoryDialogBody
          controller={makeController({ activeTab: "local" })}
        />
      </Dialog>,
    );
    expect(localHtml).toContain("add-repo-local-panel");
    expect(localHtml).toContain("add-repo-local-choose");

    const onboardingHtml = renderWithI18n(
      <OnboardingRepositoryCard disabled={false} />,
    );
    expect(onboardingHtml).toContain("onboarding-repository-step");
    expect(onboardingHtml).toContain("onboarding-add-repository-button");
  });
});

describe("Add Repository IPC command coverage", () => {
  test("exercises agent_list_github_repositories, agent_git_clone_repository, and agent_git_cancel_clone", async () => {
    const bridge = installFakeTauriBridge({
      handlers: {
        agent_list_github_repositories: () => SAMPLE_GITHUB_RESULT,
        agent_git_clone_repository: (): GitCloneRepositoryResult => ({
          ok: true,
          status: "ok",
          operationId: "op-ipc-1",
          failureKind: null,
          targetPath: "/Users/octocat/Projects/pamu",
          message: null,
          outputExcerpt: null,
          outputTruncated: false,
        }),
        agent_git_cancel_clone: () => true,
      },
    });
    try {
      const repos = await listGitHubRepositories({ query: "pamu", limit: 25 });
      expect(repos.status).toBe("ready");
      expect(repos.repositories).toHaveLength(2);

      const cloneRes = await cloneGitRepository(
        {
          remoteUrl: "https://github.com/octocat/pamu.git",
          parentDirectory: "/Users/octocat/Projects",
          folderName: "pamu",
          operationId: "op-ipc-1",
        },
        { onProgress: () => {} },
      );
      expect(cloneRes.ok).toBe(true);
      expect(cloneRes.targetPath).toBe("/Users/octocat/Projects/pamu");

      const cancelled = await cancelGitClone("op-ipc-1");
      expect(cancelled).toBe(true);
    } finally {
      bridge.restore();
    }
  });
});
