/** GitHub repository browser tab backed by host GitHub CLI (`gh`) with search and destination picker. */
import type {
  GitHubRepositoryItem,
  GitHubRepositoryListResult,
} from "@pamu/contracts";
import { cn } from "cn";
import {
  Check,
  FolderOpen,
  Globe,
  Link2,
  Loader2,
  Lock,
  RefreshCw,
  Search,
  Terminal,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { StatusBadge } from "@/components/StatusBadge";
import { Input } from "@/components/ui/input";

interface GitHubRepoTabProps {
  result: GitHubRepositoryListResult | null;
  loading: boolean;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onRefresh: () => void;
  repositories: GitHubRepositoryItem[];
  selectedRepoFullName: string | null;
  onSelectRepo: (repo: GitHubRepositoryItem) => void;
  parentDirectory: string;
  onParentDirectoryChange: (value: string) => void;
  onBrowseParentDirectory: () => void;
  targetPathPreview: string;
  onSwitchToCloneUrl: () => void;
  disabled: boolean;
}

/** Renders the GitHub tab: authenticated repo search/picker or non-blocking CLI setup guidance. */
export function GitHubRepoTab({
  result,
  loading,
  searchQuery,
  onSearchQueryChange,
  onRefresh,
  repositories,
  selectedRepoFullName,
  onSelectRepo,
  parentDirectory,
  onParentDirectoryChange,
  onBrowseParentDirectory,
  targetPathPreview,
  onSwitchToCloneUrl,
  disabled,
}: GitHubRepoTabProps) {
  const { t } = useTranslation();

  if (loading && !result) {
    return (
      <div
        data-testid="add-repo-github-loading"
        className="flex min-h-[220px] flex-col items-center justify-center gap-2 rounded-lg border border-border bg-surface/40 text-sm text-muted-foreground"
      >
        <Loader2 className="size-4 animate-spin" />
        <span>{t("addRepository.loadingRepositories")}</span>
      </div>
    );
  }

  const status = result?.status ?? "gh_not_installed";
  if (status !== "ready") {
    const title =
      status === "gh_unauthenticated"
        ? t("addRepository.ghUnauthenticatedTitle")
        : status === "failed"
          ? t("addRepository.ghListFailedTitle")
          : t("addRepository.ghNotInstalledTitle");
    const body =
      status === "gh_unauthenticated"
        ? t("addRepository.ghUnauthenticatedBody")
        : status === "failed"
          ? (result?.errorMessage ?? t("addRepository.ghUnauthenticatedBody"))
          : t("addRepository.ghNotInstalledBody");

    return (
      <div
        data-testid={`add-repo-github-status-${status}`}
        className="flex min-h-[220px] flex-col items-center justify-center gap-3 rounded-lg border border-border bg-surface/40 px-6 py-7 text-center"
      >
        <div className="flex size-10 items-center justify-center rounded-full border border-border bg-card text-muted-foreground">
          <Terminal className="size-4" />
        </div>
        <div className="max-w-sm space-y-1">
          <p className="text-sm font-medium text-foreground">{title}</p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {body}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          <Button
            size="sm"
            variant="outline"
            onClick={onRefresh}
            disabled={loading || disabled}
          >
            <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
            {t("addRepository.ghCheckAgain")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={onSwitchToCloneUrl}
            disabled={disabled}
          >
            <Link2 className="size-3.5" />
            {t("addRepository.switchToCloneUrl")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-3" data-testid="add-repo-github-panel">
      <div className="flex items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            placeholder={t("addRepository.searchPlaceholder")}
            disabled={disabled}
            data-testid="add-repo-github-search"
            className="h-8 pl-8 text-sm"
          />
        </div>
        <Button
          type="button"
          size="icon-sm"
          variant="outline"
          onClick={onRefresh}
          disabled={loading || disabled}
          aria-label={t("addRepository.refreshRepositories")}
          data-testid="add-repo-github-refresh"
        >
          <RefreshCw className={cn("size-3.5", loading && "animate-spin")} />
        </Button>
      </div>

      {result?.accountLogin && (
        <p className="text-[11px] text-muted-foreground">
          {t("addRepository.connectedAs", { login: result.accountLogin })}
        </p>
      )}

      <div
        role="listbox"
        aria-label={t("addRepository.tabGithub")}
        className="max-h-[224px] space-y-1 overflow-y-auto rounded-lg border border-border bg-surface/35 p-1.5"
      >
        {repositories.length === 0 ? (
          <div className="py-10 text-center text-xs text-muted-foreground">
            {searchQuery.trim()
              ? t("addRepository.noMatchingRepositories", {
                  query: searchQuery.trim(),
                })
              : t("addRepository.noRepositories")}
          </div>
        ) : (
          repositories.map((repo) => {
            const selected = repo.fullName === selectedRepoFullName;
            const visibilityLabel =
              repo.visibility === "private"
                ? t("addRepository.visibilityPrivate")
                : repo.visibility === "internal"
                  ? t("addRepository.visibilityInternal")
                  : t("addRepository.visibilityPublic");
            return (
              <Pressable
                key={repo.fullName}
                type="button"
                role="option"
                aria-selected={selected}
                disabled={disabled}
                onClick={() => onSelectRepo(repo)}
                data-testid={`add-repo-github-item-${repo.fullName}`}
                className={cn(
                  "flex w-full items-start justify-between gap-3 rounded-md border px-2.5 py-2 text-left transition-colors",
                  selected
                    ? "border-primary/50 bg-selected text-foreground"
                    : "border-transparent hover:bg-hover/70",
                )}
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex items-center text-sm">
                    <span className="truncate text-muted-foreground">
                      {repo.owner}/
                    </span>
                    <span className="truncate font-medium text-foreground">
                      {repo.name}
                    </span>
                  </div>
                  {repo.description && (
                    <p className="truncate text-xs text-muted-foreground">
                      {repo.description}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                  <StatusBadge tone="neutral" className="gap-1 text-[10px]">
                    {repo.isPrivate ? (
                      <Lock className="size-2.5" />
                    ) : (
                      <Globe className="size-2.5" />
                    )}
                    {visibilityLabel}
                  </StatusBadge>
                  {selected && <Check className="size-3.5 text-primary" />}
                </div>
              </Pressable>
            );
          })
        )}
      </div>

      <div className="space-y-1.5">
        <label
          htmlFor="add-repo-github-dest"
          className="text-xs font-medium text-foreground"
        >
          {t("addRepository.destinationLabel")}
        </label>
        <div className="flex items-center gap-2">
          <Input
            id="add-repo-github-dest"
            value={parentDirectory}
            onChange={(event) => onParentDirectoryChange(event.target.value)}
            placeholder={t("addRepository.destinationPlaceholder")}
            disabled={disabled}
            data-testid="add-repo-github-destination"
            className="h-8 min-w-0 flex-1 font-mono text-xs"
          />
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onBrowseParentDirectory}
            disabled={disabled}
            data-testid="add-repo-github-browse"
          >
            <FolderOpen className="size-3.5" />
            {t("addRepository.browseFolder")}
          </Button>
        </div>
        {targetPathPreview && (
          <p className="truncate font-mono text-[11px] text-muted-foreground">
            {t("addRepository.targetPathPreview", { path: targetPathPreview })}
          </p>
        )}
      </div>
    </div>
  );
}
