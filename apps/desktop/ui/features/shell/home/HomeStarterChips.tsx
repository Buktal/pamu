/**
 * Renders the horizontal row of quick starter prompt pills beneath the Home workbench composer.
 */
import { Bug, Layers, SlidersHorizontal, Sparkles } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";

export interface HomeStarterChipsProps {
  onSelectPrompt: (prompt: string) => void;
  onOpenSettings: () => void;
}

const STARTER_CHIP_CLASS =
  "gap-1.5 bg-surface px-3 font-normal text-muted-foreground hover:border-border-hover hover:text-foreground";

// Renders quick-fill prompt starter chips and the Settings shortcut pill for HomeView.
export function HomeStarterChips({
  onSelectPrompt,
  onOpenSettings,
}: HomeStarterChipsProps) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center justify-center gap-2">
      <Button
        type="button"
        variant="outline"
        onClick={() => onSelectPrompt(t("home.pillFixBugPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Bug />
        <span>{t("home.pillFixBug")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        onClick={() => onSelectPrompt(t("home.pillReviewPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Sparkles />
        <span>{t("home.pillReview")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        onClick={() => onSelectPrompt(t("home.pillArchPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Layers />
        <span>{t("home.pillArch")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        onClick={onOpenSettings}
        className={STARTER_CHIP_CLASS}
      >
        <SlidersHorizontal />
        <span>{t("home.pillSettings")}</span>
      </Button>
    </div>
  );
}
