/** Unified Add Repository modal supporting GitHub CLI browsing, Git URL cloning, and Local Folder open. */
import type { GitHubRepositoryListResult } from "@pamu/contracts";
import { FolderOpen, GitBranch, Link2, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import {
  AppDialogContent,
  AppDialogDescription,
  AppDialogFooter,
  AppDialogHeader,
  AppDialogTitle,
} from "@/components/Overlays";
import {
  SegmentedControl,
  type SegmentedControlOption,
} from "@/components/SegmentedControl";
import { Dialog } from "@/components/ui/dialog";
import {
  type AddRepositoryTab,
  useAddRepositoryStore,
} from "./addRepositoryStore";
import { CloneProgressPanel } from "./CloneProgressPanel";
import { CloneUrlTab } from "./CloneUrlTab";
import { GitHubRepoTab } from "./GitHubRepoTab";
import { LocalFolderTab } from "./LocalFolderTab";
import {
  type AddRepositoryDialogController,
  useAddRepositoryDialog,
} from "./useAddRepositoryDialog";

export interface AddRepositoryDialogBodyProps {
  controller: AddRepositoryDialogController;
}

/** Unportaled modal body exported for direct unit testing and visual verification. */
export function AddRepositoryDialogBody({
  controller,
}: AddRepositoryDialogBodyProps) {
  const { t } = useTranslation();
  const isCloning =
    controller.cloneState.status === "running" ||
    controller.cloneState.status === "cancelling";

  const tabOptions: readonly SegmentedControlOption<AddRepositoryTab>[] = [
    {
      value: "github",
      label: t("addRepository.tabGithub"),
      icon: <GitBranch className="size-3.5" />,
      testId: "add-repo-tab-github",
    },
    {
      value: "url",
      label: t("addRepository.tabCloneUrl"),
      icon: <Link2 className="size-3.5" />,
      testId: "add-repo-tab-url",
    },
    {
      value: "local",
      label: t("addRepository.tabLocalFolder"),
      icon: <FolderOpen className="size-3.5" />,
      testId: "add-repo-tab-local",
    },
  ];

  return (
    <div className="space-y-4" data-testid="add-repository-dialog-body">
      <AppDialogHeader className="space-y-1">
        <AppDialogTitle>{t("addRepository.title")}</AppDialogTitle>
        <AppDialogDescription>
          {t("addRepository.description")}
        </AppDialogDescription>
      </AppDialogHeader>

      <SegmentedControl
        value={controller.activeTab}
        onValueChange={controller.setActiveTab}
        options={tabOptions}
        ariaLabel={t("addRepository.tabsLabel")}
        variant="recessed"
        fullWidth
        disabled={isCloning}
        testId="add-repo-tabs"
      />

      {controller.activeTab === "github" && (
        <GitHubRepoTab
          result={controller.githubResult}
          loading={controller.githubLoading}
          searchQuery={controller.searchQuery}
          onSearchQueryChange={controller.setSearchQuery}
          onRefresh={controller.refreshGitHubRepos}
          repositories={controller.filteredRepositories}
          selectedRepoFullName={controller.selectedRepoFullName}
          onSelectRepo={controller.selectRepo}
          parentDirectory={controller.parentDirectory}
          onParentDirectoryChange={controller.setParentDirectory}
          onBrowseParentDirectory={() =>
            void controller.browseParentDirectory()
          }
          targetPathPreview={controller.targetPathPreview}
          onSwitchToCloneUrl={() => controller.setActiveTab("url")}
          disabled={isCloning}
        />
      )}

      {controller.activeTab === "url" && (
        <CloneUrlTab
          cloneUrl={controller.cloneUrl}
          onCloneUrlChange={controller.setCloneUrl}
          urlError={controller.urlError}
          parentDirectory={controller.parentDirectory}
          onParentDirectoryChange={controller.setParentDirectory}
          onBrowseParentDirectory={() =>
            void controller.browseParentDirectory()
          }
          folderName={controller.folderName}
          onFolderNameChange={controller.setFolderName}
          folderNameError={controller.folderNameError}
          targetPathPreview={controller.targetPathPreview}
          disabled={isCloning}
        />
      )}

      {controller.activeTab === "local" && (
        <LocalFolderTab
          opening={controller.localOpening}
          onOpenLocalFolder={() => void controller.openLocalFolder()}
        />
      )}

      {controller.activeTab !== "local" && (
        <CloneProgressPanel
          cloneState={controller.cloneState}
          onRetry={controller.resetCloneError}
        />
      )}

      <AppDialogFooter className="gap-2 pt-1">
        {isCloning ? (
          <Button
            type="button"
            variant="destructive"
            size="sm"
            disabled={controller.cloneState.status === "cancelling"}
            onClick={() => void controller.cancelActiveClone()}
            data-testid="add-repo-cancel-clone"
          >
            {controller.cloneState.status === "cancelling"
              ? t("addRepository.cancellingClone")
              : t("addRepository.cancelCloneAction")}
          </Button>
        ) : (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={controller.handleRequestClose}
            data-testid="add-repo-cancel"
          >
            {t("addRepository.cancelAction")}
          </Button>
        )}

        {controller.activeTab !== "local" && (
          <Button
            type="button"
            size="sm"
            disabled={!controller.canStartClone}
            onClick={() => void controller.startClone()}
            data-testid="add-repo-clone-submit"
          >
            {isCloning && <Loader2 className="size-3.5 animate-spin" />}
            {isCloning
              ? t("addRepository.cloningAction")
              : t("addRepository.cloneAction")}
          </Button>
        )}
      </AppDialogFooter>
    </div>
  );
}

export interface AddRepositoryDialogProps {
  initialGitHubData?: GitHubRepositoryListResult | null;
}

/** Global dialog mounted in `ShellDialogsHost` when `useAddRepositoryStore` is open. */
export function AddRepositoryDialog({
  initialGitHubData,
}: AddRepositoryDialogProps) {
  const open = useAddRepositoryStore((state) => state.open);
  const initialTab = useAddRepositoryStore((state) => state.initialTab);
  const close = useAddRepositoryStore(
    (state) => state.closeAddRepositoryDialog,
  );

  const controller = useAddRepositoryDialog({
    open,
    initialTab,
    onClose: close,
    initialGitHubData,
  });

  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) {
          controller.handleRequestClose();
        }
      }}
    >
      <AppDialogContent
        className="sm:max-w-[540px]"
        data-testid="add-repository-dialog"
      >
        <AddRepositoryDialogBody controller={controller} />
      </AppDialogContent>
    </Dialog>
  );
}
