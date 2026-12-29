/**
 * Renders the horizontal row of quick starter prompt pills beneath the Home workbench composer
 * with staggered 260ms waterfall entrance (`65ms` step) and 70% -> 100% content hover contrast.
 */
import { cn } from "cn";
import { Bug, FileText, GitCompareArrows, Layers } from "lucide-react";
import type { CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useHorizontalScrollFade } from "@/components/motion";

export interface HomeStarterChipsProps {
  onSelectPrompt: (prompt: string) => void;
  className?: string;
}

const WATERFALL_STEP_MS = 65;

const STARTER_CHIP_CLASS =
  "pamu-starter-waterfall h-8 min-w-0 justify-start gap-1.5 overflow-hidden rounded-lg border-border bg-transparent px-3 text-left text-base font-normal text-foreground hover:border-border-hover hover:bg-hover";

const STARTER_CHIP_ICON_CLASS =
  "flex size-4 shrink-0 items-center justify-center text-foreground opacity-70 transition-opacity group-hover/button:opacity-100 group-focus-visible/button:opacity-100 motion-reduce:transition-none";

const STARTER_CHIP_LABEL_CLASS =
  "min-w-0 max-w-64 truncate text-base text-foreground opacity-70 transition-opacity group-hover/button:opacity-100 group-focus-visible/button:opacity-100 motion-reduce:transition-none";

// Builds inline CSS delay variable for a staggered waterfall starter chip item.
function waterfallDelayStyle(index: number): CSSProperties {
  return {
    "--pamu-starter-delay": `${index * WATERFALL_STEP_MS}ms`,
  } as CSSProperties;
}

// Renders quick-fill prompt starter chips for HomeView.
export function HomeStarterChips({
  onSelectPrompt,
  className,
}: HomeStarterChipsProps) {
  const { t } = useTranslation();
  const { scrollRef, fadeLeft, fadeRight } = useHorizontalScrollFade();

  return (
    <div
      ref={scrollRef}
      data-testid="home-starter-chips"
      data-fade-left={String(fadeLeft)}
      data-fade-right={String(fadeRight)}
      className={cn(
        "pamu-scrollbar-hidden pamu-scroll-fade-x w-full min-w-0 overflow-x-auto",
        className,
      )}
    >
      <div className="mx-auto flex w-max items-center gap-2.5 sm:gap-3">
        <Button
          type="button"
          variant="outline"
          size="lg"
          style={waterfallDelayStyle(0)}
          onClick={() => onSelectPrompt(t("home.pillFixBugPrompt"))}
          className={STARTER_CHIP_CLASS}
        >
          <span className={STARTER_CHIP_ICON_CLASS}>
            <Bug className="size-4" />
          </span>
          <span className={STARTER_CHIP_LABEL_CLASS}>
            {t("home.pillFixBug")}
          </span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="lg"
          style={waterfallDelayStyle(1)}
          onClick={() => onSelectPrompt(t("home.pillReviewPrompt"))}
          className={STARTER_CHIP_CLASS}
        >
          <span className={STARTER_CHIP_ICON_CLASS}>
            <GitCompareArrows className="size-4" />
          </span>
          <span className={STARTER_CHIP_LABEL_CLASS}>
            {t("home.pillReview")}
          </span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="lg"
          style={waterfallDelayStyle(2)}
          onClick={() => onSelectPrompt(t("home.pillArchPrompt"))}
          className={STARTER_CHIP_CLASS}
        >
          <span className={STARTER_CHIP_ICON_CLASS}>
            <Layers className="size-4" />
          </span>
          <span className={STARTER_CHIP_LABEL_CLASS}>{t("home.pillArch")}</span>
        </Button>

        <Button
          type="button"
          variant="outline"
          size="lg"
          style={waterfallDelayStyle(3)}
          onClick={() => onSelectPrompt(t("home.pillSummarizePrompt"))}
          className={STARTER_CHIP_CLASS}
        >
          <span className={STARTER_CHIP_ICON_CLASS}>
            <FileText className="size-4" />
          </span>
          <span className={STARTER_CHIP_LABEL_CLASS}>
            {t("home.pillSummarize")}
          </span>
        </Button>
      </div>
    </div>
  );
}
