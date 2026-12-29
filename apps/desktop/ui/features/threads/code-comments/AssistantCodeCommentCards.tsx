/**
 * Collapsible inline code review comment card list rendered below assistant responses and subagent reviews.
 * Clicking a row opens the referenced workspace file at the target line range with an inline annotation card.
 */

import { cn } from "cn";
import { ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import { codeCommentPriorityBadgeClass } from "@/components/code-view";
import type { CodeReviewCommentTarget } from "@/lib/code-comments";

interface AssistantCodeCommentCardsProps {
  cards: readonly CodeReviewCommentTarget[];
  onOpenComment?: (comment: CodeReviewCommentTarget) => void;
}

// Formats the concise `file:start-end` location label for one review comment row.
function formatCommentLocation(card: CodeReviewCommentTarget): string {
  if (card.startLine === undefined) return card.relativePath;
  if (card.endLine !== undefined && card.endLine !== card.startLine) {
    return `${card.relativePath}:${card.startLine}–${card.endLine}`;
  }
  return `${card.relativePath}:${card.startLine}`;
}

// Renders a collapsible card listing actionable inline code review comments for one turn or subagent.
export function AssistantCodeCommentCards({
  cards,
  onOpenComment,
}: AssistantCodeCommentCardsProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  if (cards.length === 0) return null;

  const heading =
    cards.length === 1
      ? t("thread.codeCommentsCountOne", { count: cards.length })
      : t("thread.codeCommentsCountMany", { count: cards.length });

  const p0Count = cards.filter((card) => card.priority === 0).length;
  const p1Count = cards.filter((card) => card.priority === 1).length;

  return (
    <section
      data-testid="assistant-code-comment-cards"
      className="overflow-hidden rounded-xl border border-border bg-card"
    >
      <Pressable
        type="button"
        data-testid="assistant-code-comment-header"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex h-10 w-full cursor-pointer items-center gap-2 px-3 text-left text-base font-medium text-foreground transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <ChevronRight
          className={cn(
            "size-4 shrink-0 text-subtle-foreground transition-transform duration-150 motion-reduce:transition-none",
            open && "rotate-90",
          )}
        />
        <span className="truncate">{heading}</span>
        {p0Count > 0 && (
          <span
            className={cn(
              "shrink-0 rounded border px-1.5 py-px text-xs font-medium tabular-nums",
              codeCommentPriorityBadgeClass(0),
            )}
          >
            P0 · {p0Count}
          </span>
        )}
        {p1Count > 0 && (
          <span
            className={cn(
              "shrink-0 rounded border px-1.5 py-px text-xs font-medium tabular-nums",
              codeCommentPriorityBadgeClass(1),
            )}
          >
            P1 · {p1Count}
          </span>
        )}
      </Pressable>

      {open && (
        <ul
          data-testid="assistant-code-comment-list"
          className="m-0 flex list-none flex-col divide-y divide-border/40 border-t border-border p-0"
        >
          {cards.map((card) => {
            const location = formatCommentLocation(card);
            return (
              <li key={card.id} className="m-0 p-0">
                <Pressable
                  type="button"
                  data-testid="assistant-code-comment-row"
                  data-code-comment-path={card.relativePath}
                  onClick={() => onOpenComment?.(card)}
                  className="flex min-h-10 w-full min-w-0 cursor-pointer items-center gap-2.5 px-4 py-2 text-left transition-colors hover:bg-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                >
                  {card.priority !== undefined && (
                    <span
                      className={cn(
                        "shrink-0 rounded border px-1.5 py-px text-xs font-medium tabular-nums",
                        codeCommentPriorityBadgeClass(card.priority),
                      )}
                    >
                      P{card.priority}
                    </span>
                  )}
                  <span className="min-w-0 shrink truncate text-base font-medium text-foreground">
                    {card.title}
                  </span>
                  <span className="min-w-0 shrink truncate font-mono text-sm text-subtle-foreground">
                    {location}
                  </span>
                </Pressable>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
