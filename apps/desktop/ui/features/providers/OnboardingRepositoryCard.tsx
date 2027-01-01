/** Optional repository setup prompt shown in OnboardingView once at least one agent is ready. */
import { FolderGit2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { openAddRepositoryDialog } from "@/state";

interface OnboardingRepositoryCardProps {
  disabled: boolean;
}

/** Displays a compact optional step to add a repository during first-run onboarding. */
export function OnboardingRepositoryCard({
  disabled,
}: OnboardingRepositoryCardProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="onboarding-repository-step"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3"
    >
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-foreground">
          <FolderGit2 className="size-4" />
        </div>
        <div className="min-w-0 space-y-0.5">
          <p className="text-sm font-medium text-foreground">
            {t("onboarding.addRepoTitle")}
          </p>
          <p className="text-xs text-muted-foreground">
            {t("onboarding.addRepoDescription")}
          </p>
        </div>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={disabled}
        data-testid="onboarding-add-repository-button"
        onClick={() => openAddRepositoryDialog("github")}
      >
        {t("onboarding.addRepoAction")}
      </Button>
    </div>
  );
}
