/**
 * Renders the horizontal row of quick starter prompt pills beneath the Home workbench composer
 * with staggered 260ms waterfall entrance (`65ms` step) and subtle 70% -> 100% hover contrast.
 */
import { Bug, Layers, SlidersHorizontal, Sparkles } from "lucide-react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";

export interface HomeStarterChipsProps {
  onSelectPrompt: (prompt: string) => void;
  onOpenSettings: () => void;
}

const WATERFALL_STEP_MS = 65;

const STARTER_CHIP_CLASS =
  "pamu-starter-waterfall h-8 gap-1.5 rounded-lg bg-surface px-3 text-sm font-normal text-muted-foreground opacity-70 hover:border-border-hover hover:bg-surface-hover hover:text-foreground hover:opacity-100 focus-visible:opacity-100 transition-[color,background-color,border-color,opacity]";

// Builds inline CSS delay variable for a staggered waterfall starter chip item.
function waterfallDelayStyle(index: number): CSSProperties {
  return {
    "--pamu-starter-delay": `${index * WATERFALL_STEP_MS}ms`,
  } as CSSProperties;
}

// Renders quick-fill prompt starter chips and the Settings shortcut pill for HomeView.
export function HomeStarterChips({
  onSelectPrompt,
  onOpenSettings,
}: HomeStarterChipsProps) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="home-starter-chips"
      className="flex flex-wrap items-center justify-center gap-2"
    >
      <Button
        type="button"
        variant="outline"
        size="lg"
        style={waterfallDelayStyle(0)}
        onClick={() => onSelectPrompt(t("home.pillFixBugPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Bug />
        <span>{t("home.pillFixBug")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        size="lg"
        style={waterfallDelayStyle(1)}
        onClick={() => onSelectPrompt(t("home.pillReviewPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Sparkles />
        <span>{t("home.pillReview")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        size="lg"
        style={waterfallDelayStyle(2)}
        onClick={() => onSelectPrompt(t("home.pillArchPrompt"))}
        className={STARTER_CHIP_CLASS}
      >
        <Layers />
        <span>{t("home.pillArch")}</span>
      </Button>

      <Button
        type="button"
        variant="outline"
        size="lg"
        style={waterfallDelayStyle(3)}
        onClick={onOpenSettings}
        className={STARTER_CHIP_CLASS}
      >
        <SlidersHorizontal />
        <span>{t("home.pillSettings")}</span>
      </Button>
    </div>
  );
}
