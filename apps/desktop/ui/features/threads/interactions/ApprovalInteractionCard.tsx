/**
 * Docked tool approval card displaying parsed target/impact details,
 * raw payload inspection, keyboard-accessible option rows, and verbatim option ID submission.
 */

import type {
  InteractionOption,
  InteractionReply,
  InteractionRequest,
} from "@pamu/contracts";
import { cva } from "class-variance-authority";
import { cn } from "cn";
import {
  ChevronDown,
  ChevronRight,
  FilePenLine,
  Globe,
  Search,
  ShieldAlert,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge, type StatusBadgeTone } from "@/components/StatusBadge";
import type { TranslationKey } from "@/i18n";
import { isImeComposing } from "@/lib/shortcuts";
import {
  type ApprovalImpactKind,
  classifyApprovalOptionTone,
  summarizeApprovalRequest,
} from "./interactionModel";
import { SubagentOriginBadge } from "./SubagentOriginBadge";

type ApprovalRequest = Extract<InteractionRequest, { kind: "approval" }>;

interface ApprovalInteractionCardProps {
  request: ApprovalRequest;
  queueCount: number;
  submitting: boolean;
  errorMessage: string | null;
  onRespond: (reply: InteractionReply) => void;
}

const IMPACT_BADGE_TONE: Record<ApprovalImpactKind, StatusBadgeTone> = {
  command: "warning",
  write: "warning",
  network: "info",
  read: "neutral",
  tool: "neutral",
};

const optionRowVariants = cva(
  "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      tone: {
        approve: "text-foreground hover:bg-hover",
        deny: "text-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground",
        neutral: "text-foreground hover:bg-hover",
      },
      highlighted: {
        true: "bg-selected",
        false: "",
      },
    },
    defaultVariants: {
      tone: "neutral",
      highlighted: false,
    },
  },
);

const IMPACT_META: Record<
  ApprovalImpactKind,
  { labelKey: TranslationKey; icon: typeof Wrench }
> = {
  command: { labelKey: "thread.approvalImpactCommand", icon: Terminal },
  write: { labelKey: "thread.approvalImpactWrite", icon: FilePenLine },
  read: { labelKey: "thread.approvalImpactRead", icon: Search },
  network: { labelKey: "thread.approvalImpactNetwork", icon: Globe },
  tool: { labelKey: "thread.approvalImpactTool", icon: Wrench },
};

// Renders one pending approval request docked above the thread composer.
export function ApprovalInteractionCard({
  request,
  queueCount,
  submitting,
  errorMessage,
  onRespond,
}: ApprovalInteractionCardProps) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showRawDetail, setShowRawDetail] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Focuses the approval card on mount so keyboard navigation and 1/2/3 shortcuts work immediately.
  useEffect(() => {
    cardRef.current?.focus();
  }, []);

  const summary = summarizeApprovalRequest(request.title, request.detail);
  const impactMeta = IMPACT_META[summary.impactKind];
  const ImpactIcon = impactMeta.icon;
  const boundedSelectedIndex =
    request.options.length === 0
      ? -1
      : Math.min(selectedIndex, request.options.length - 1);

  // Moves highlight and DOM focus together so pressing Enter always activates the highlighted option.
  const focusOptionAt = (nextIndex: number) => {
    setSelectedIndex(nextIndex);
    optionRefs.current[nextIndex]?.focus();
  };

  // Dispatches the exact provider option ID verbatim without rewriting or inferring values.
  const submitOption = (option: InteractionOption) => {
    if (submitting) return;
    onRespond({ type: "choose", optionId: option.id });
  };

  // Supports ArrowUp/ArrowDown, 1/2/3 digit shortcuts, and Escape navigation while yielding to IME composition and text inputs.
  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    const target = event.target as HTMLElement | null;
    const inTextField =
      target !== null &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    if (
      !inTextField &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      /^[1-9]$/.test(event.key)
    ) {
      const idx = Number.parseInt(event.key, 10) - 1;
      const matched = request.options[idx];
      if (matched) {
        event.preventDefault();
        submitOption(matched);
        return;
      }
    }
    if (event.key === "ArrowDown" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt((boundedSelectedIndex + 1) % request.options.length);
    } else if (event.key === "ArrowUp" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt(
        (boundedSelectedIndex - 1 + request.options.length) %
          request.options.length,
      );
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onRespond({ type: "dismiss" });
    }
  };

  return (
    <section
      ref={cardRef}
      tabIndex={-1}
      aria-label={t("thread.approvalCardTitle")}
      onKeyDown={handleCardKeyDown}
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3 shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <ShieldAlert className="size-4 shrink-0 text-warning-surface-foreground" />
            <span className="text-base font-medium text-foreground">
              {t("thread.approvalCardTitle")}
            </span>
            {request.subagentOrigin && (
              <SubagentOriginBadge origin={request.subagentOrigin} />
            )}
            <StatusBadge tone="neutral" className="font-mono text-foreground">
              {summary.toolName}
            </StatusBadge>
            <StatusBadge tone={IMPACT_BADGE_TONE[summary.impactKind]}>
              <ImpactIcon />
              <span>{t(impactMeta.labelKey)}</span>
            </StatusBadge>
            {queueCount > 1 && (
              <StatusBadge tone="neutral" className="font-normal">
                {t("thread.interactionQueueBadge", {
                  current: 1,
                  total: queueCount,
                })}
              </StatusBadge>
            )}
          </div>

          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={submitting}
            onClick={() => onRespond({ type: "dismiss" })}
            className="gap-1 text-muted-foreground"
          >
            <X />
            <span>{t("thread.approvalDismissAction")}</span>
          </Button>
        </div>

        {(summary.reason || summary.targetSummary || summary.rawDetail) && (
          <div className="flex flex-col gap-2 rounded-xl border border-border-subtle bg-surface p-2.5">
            {summary.reason && (
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("thread.approvalReasonLabel")}
                </span>
                <p className="text-sm leading-relaxed text-foreground">
                  {summary.reason}
                </p>
              </div>
            )}

            {summary.targetSummary && (
              <div className="flex flex-col gap-0.5">
                <span className="text-xs font-medium text-muted-foreground">
                  {t("thread.approvalTargetLabel")}
                </span>
                <code className="block overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border-subtle bg-card px-2.5 py-1.5 font-mono text-xs text-foreground">
                  {summary.targetSummary}
                </code>
              </div>
            )}

            {summary.rawDetail && (
              <Collapsible
                open={showRawDetail}
                onOpenChange={setShowRawDetail}
                className="flex flex-col gap-1.5"
              >
                <CollapsibleTrigger
                  render={
                    <Pressable
                      type="button"
                      className="inline-flex w-fit items-center gap-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    />
                  }
                >
                  {showRawDetail ? (
                    <ChevronDown className="size-3.5" />
                  ) : (
                    <ChevronRight className="size-3.5" />
                  )}
                  <span>
                    {showRawDetail
                      ? t("thread.approvalDetailsHide")
                      : t("thread.approvalDetailsShow")}
                  </span>
                </CollapsibleTrigger>
                <SmoothCollapsibleContent>
                  <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg border border-border-subtle bg-card p-2.5 font-mono text-xs text-muted-foreground">
                    {summary.rawDetail}
                  </pre>
                </SmoothCollapsibleContent>
              </Collapsible>
            )}
          </div>
        )}
      </div>

      <div className="flex shrink-0 flex-col gap-1">
        {request.options.map((option, index) => {
          const tone = classifyApprovalOptionTone(option);
          const highlighted = index === boundedSelectedIndex;
          return (
            <Pressable
              key={option.id}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              type="button"
              disabled={submitting}
              onFocus={() => setSelectedIndex(index)}
              onClick={() => submitOption(option)}
              className={cn(optionRowVariants({ tone, highlighted }))}
            >
              <span className="w-5 shrink-0 font-mono text-sm font-medium text-muted-foreground">
                {index + 1}.
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-base font-medium">{option.label}</span>
                {option.description && (
                  <span className="text-sm text-muted-foreground">
                    {option.description}
                  </span>
                )}
              </span>
            </Pressable>
          );
        })}
      </div>

      {errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={errorMessage}
        />
      )}

      <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-muted-foreground">
        {submitting ? (
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <AppSpinner className="size-3" />
            <span>{t("thread.interactionSubmitting")}</span>
          </span>
        ) : (
          <span>{t("thread.approvalKeyboardHint")}</span>
        )}
      </div>
    </section>
  );
}
