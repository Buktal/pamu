/**
 * Flat PR / MR checkout tab section inside `HomeWorktreePickerPanel`.
 * Accepts `#123`, `!45`, plain numbers, or full GitHub PR / GitLab MR URLs and exposes an
 * immediate secondary CTA to fetch, check out, and open a linked chat (validated by Rust).
 */

import { GitPullRequest } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { FormFieldLabel } from "@/components/FormField";
import { Input } from "@/components/ui/input";
import { isImeComposing } from "@/lib/shortcuts";
import type { HomeWorktreeSelection } from "./worktreeCreationModel";

type EnabledWorktreeSelection = Extract<
  HomeWorktreeSelection,
  { enabled: true }
>;

export interface HomeWorktreePrSectionProps {
  selection: Extract<EnabledWorktreeSelection, { mode: "pr" }>;
  onChangeSelection: (next: EnabledWorktreeSelection) => void;
  onCheckoutNow?: () => void;
}

// Renders the flat PR / MR reference input, note, and quick checkout action.
export function HomeWorktreePrSection({
  selection,
  onChangeSelection,
  onCheckoutNow,
}: HomeWorktreePrSectionProps) {
  const { t } = useTranslation();
  const hasReference = selection.prReference.trim().length > 0;

  return (
    <div className="flex flex-col gap-2 px-3 py-2.5">
      <FormFieldLabel
        htmlFor="worktree-pr-reference-input"
        className="text-xs font-medium text-muted-foreground"
      >
        {t("worktreeFlow.prReferenceLabel")}
      </FormFieldLabel>

      <Input
        id="worktree-pr-reference-input"
        data-testid="worktree-pr-reference-input"
        type="text"
        value={selection.prReference}
        spellCheck={false}
        autoComplete="off"
        placeholder={t("worktreeFlow.prReferencePlaceholder")}
        onChange={(event) =>
          onChangeSelection({
            enabled: true,
            mode: "pr",
            prReference: event.target.value,
          })
        }
        onKeyDown={(event) => {
          if (
            event.key === "Enter" &&
            !isImeComposing(event.nativeEvent) &&
            hasReference &&
            onCheckoutNow
          ) {
            event.preventDefault();
            onCheckoutNow();
          }
        }}
        className="h-7 w-full min-w-0 rounded-md border border-input-border bg-input px-2 font-mono text-sm text-foreground placeholder:text-subtle-foreground md:text-sm focus-visible:border-ring focus-visible:ring-1 focus-visible:ring-ring"
      />

      <p className="text-xs leading-relaxed text-subtle-foreground">
        {t("worktreeFlow.prCheckoutNote")}
      </p>

      {onCheckoutNow && (
        <div className="flex justify-end pt-0.5">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="worktree-pr-checkout-now"
            disabled={!hasReference}
            onClick={onCheckoutNow}
            className="gap-1.5"
          >
            <GitPullRequest />
            <span>{t("worktreeFlow.prCheckoutNowAction")}</span>
          </Button>
        </div>
      )}
    </div>
  );
}
