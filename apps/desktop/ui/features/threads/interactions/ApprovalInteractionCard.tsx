/**
 * Docked tool approval card displaying parsed target/impact details,
 * raw payload inspection, keyboard-accessible option rows, and verbatim option ID submission.
 */

import type {
  CommandRuleEffect,
  InteractionOption,
  InteractionReply,
  InteractionRequest,
} from "@pamu/contracts";
import { cva } from "class-variance-authority";
import { cn } from "cn";
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  EyeOff,
  FilePenLine,
  Globe,
  Search,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  Terminal,
  Wrench,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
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
import { isImeComposing, useShortcut } from "@/lib/shortcuts";
import { appToast, isBlockingModalOpen } from "@/state";
import {
  type ApprovalImpactKind,
  classifyApprovalOptionTone,
  extractCommandRulePattern,
  hasUnsafeShellSyntaxForAllowRule,
  selectAllowOnceOptionId,
  selectDenyOptionId,
  shouldEscapeDismissApproval,
  shouldFocusApprovalCardOnMount,
  summarizeApprovalRequest,
} from "./interactionModel";
import { SubagentOriginBadge } from "./SubagentOriginBadge";

type ApprovalRequest = Extract<InteractionRequest, { kind: "approval" }>;

interface ApprovalInteractionCardProps {
  request: ApprovalRequest;
  queueCount: number;
  submitting: boolean;
  errorMessage: string | null;
  compact?: boolean;
  onRespond: (reply: InteractionReply) => void;
  onSaveCommandRule?: (
    effect: CommandRuleEffect,
    pattern: string,
    reply: InteractionReply,
  ) => void;
}

const IMPACT_BADGE_TONE: Record<ApprovalImpactKind, StatusBadgeTone> = {
  command: "warning",
  write: "warning",
  network: "neutral",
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

// Renders the approval card heading, tool metadata, impact badge, queue count, and dismiss button.
function ApprovalCardHeader({
  request,
  summary,
  queueCount,
  submitting,
  onDismiss,
}: {
  request: ApprovalRequest;
  summary: ReturnType<typeof summarizeApprovalRequest>;
  queueCount: number;
  submitting: boolean;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const impactMeta = IMPACT_META[summary.impactKind];
  const ImpactIcon = impactMeta.icon;
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ShieldAlert className="size-4 shrink-0 text-warning-surface-foreground" />
        <span className="text-base font-medium text-foreground">
          {t("thread.approvalCardTitle")}
        </span>
        {request.subagentOrigin && (
          <SubagentOriginBadge origin={request.subagentOrigin} />
        )}
        <span className="font-mono text-xs text-muted-foreground">
          {summary.toolName}
        </span>
        {summary.impactKind === "command" || summary.impactKind === "write" ? (
          <StatusBadge tone={IMPACT_BADGE_TONE[summary.impactKind]}>
            <ImpactIcon />
            <span>{t(impactMeta.labelKey)}</span>
          </StatusBadge>
        ) : (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <ImpactIcon className="size-3.5" />
            <span>{t(impactMeta.labelKey)}</span>
          </span>
        )}
        {queueCount > 1 && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {t("thread.interactionQueueBadge", {
              current: 1,
              total: queueCount,
            })}
          </span>
        )}
      </div>

      <Button
        type="button"
        variant="ghost"
        size="xs"
        disabled={submitting}
        onClick={onDismiss}
        className="gap-1 text-muted-foreground"
      >
        <X />
        <span>{t("thread.approvalDismissAction")}</span>
      </Button>
    </div>
  );
}

// Renders approval rationale, target summary, optional URL elicitation link, hidden-field
// redaction count disclosure, and collapsible raw JSON/text detail.
function ApprovalCardPayload({
  summary,
  elicitationUrl,
  redactedFieldCount,
  showRawDetail,
  onShowRawDetailChange,
}: {
  summary: ReturnType<typeof summarizeApprovalRequest>;
  elicitationUrl: string | null;
  redactedFieldCount: number;
  showRawDetail: boolean;
  onShowRawDetailChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  if (
    !summary.reason &&
    !summary.targetSummary &&
    !summary.rawDetail &&
    !elicitationUrl &&
    redactedFieldCount <= 0
  ) {
    return null;
  }
  const handleOpenLink = () => {
    if (!elicitationUrl) return;
    void openExternalUrl(elicitationUrl).catch((error) => {
      appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
    });
  };
  return (
    <div className="flex flex-col gap-2 rounded-xl bg-surface-recessed px-3 py-2.5">
      {summary.reason && (
        <p className="text-sm leading-relaxed text-foreground">
          {summary.reason}
        </p>
      )}
      {summary.targetSummary && (
        <code className="pamu-code-body block overflow-x-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] font-mono text-foreground">
          {summary.targetSummary}
        </code>
      )}
      {elicitationUrl && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="xs"
            data-testid="approval-open-url-button"
            onClick={handleOpenLink}
            className="gap-1.5"
          >
            <ExternalLink className="size-3.5" />
            <span>{t("thread.approvalOpenExternalLink")}</span>
          </Button>
        </div>
      )}
      {redactedFieldCount > 0 && (
        <div
          data-testid="approval-redacted-fields-notice"
          className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
        >
          <EyeOff className="size-3.5 shrink-0" />
          <span>
            {t("thread.approvalRedactedFieldsNotice", {
              count: redactedFieldCount,
            })}
          </span>
        </div>
      )}
      {summary.rawDetail && (
        <Collapsible
          open={showRawDetail}
          onOpenChange={onShowRawDetailChange}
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
            <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] border-t border-border-subtle pt-2 font-mono text-xs text-muted-foreground">
              {summary.rawDetail}
            </pre>
          </SmoothCollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
}

// Renders workspace command allow/deny rule shortcuts beneath the approval choices.
function ApprovalRuleActionBar({
  commandRulePattern,
  targetSummary,
  allowOnceOptionId,
  denyOptionId,
  allowRuleUnsafe,
  submitting,
  onSaveCommandRule,
}: {
  commandRulePattern: string;
  targetSummary: string | null;
  allowOnceOptionId: string | null;
  denyOptionId: string | null;
  allowRuleUnsafe: boolean;
  submitting: boolean;
  onSaveCommandRule: NonNullable<
    ApprovalInteractionCardProps["onSaveCommandRule"]
  >;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 flex-col gap-2 border-t border-border-subtle pt-2">
      {commandRulePattern !== targetSummary && (
        <div className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0 pt-0.5">
            {t("thread.approvalWorkspaceRuleScope")}
          </span>
          <code className="max-h-16 min-w-0 overflow-y-auto rounded bg-surface-recessed px-1.5 py-0.5 font-mono text-xs whitespace-pre-wrap break-all [overflow-wrap:anywhere] text-foreground">
            {commandRulePattern}
          </code>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {allowOnceOptionId && !allowRuleUnsafe && (
          <Button
            type="button"
            variant="outline"
            size="xs"
            disabled={submitting}
            onClick={() =>
              onSaveCommandRule("allow", commandRulePattern, {
                type: "choose",
                optionId: allowOnceOptionId,
              })
            }
            className="gap-1.5"
            data-testid="approval-always-allow-button"
          >
            <ShieldCheck className="size-3.5 text-success-surface-foreground" />
            <span>{t("thread.approvalAlwaysAllowRule")}</span>
          </Button>
        )}
        <Button
          type="button"
          variant="destructive-outline"
          size="xs"
          data-testid="approval-never-allow-button"
          disabled={submitting}
          onClick={() =>
            onSaveCommandRule(
              "deny",
              commandRulePattern,
              denyOptionId
                ? { type: "choose", optionId: denyOptionId }
                : { type: "dismiss" },
            )
          }
          className="gap-1.5"
        >
          <ShieldBan className="size-3.5" />
          <span>{t("thread.approvalNeverAllowRule")}</span>
        </Button>
        {allowRuleUnsafe && (
          <span className="text-xs text-subtle-foreground">
            {t("thread.approvalRuleUnsafeSyntaxHint")}
          </span>
        )}
      </div>
    </div>
  );
}

// Renders one pending approval request docked above the thread composer.
export function ApprovalInteractionCard({
  request,
  queueCount,
  submitting,
  errorMessage,
  compact = false,
  onRespond,
  onSaveCommandRule,
}: ApprovalInteractionCardProps) {
  const { t } = useTranslation();
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [showRawDetail, setShowRawDetail] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Focuses the approval card on mount (handing off cleanly from the exiting thread composer)
  // unless the user is typing in an external input, editor, or terminal.
  useEffect(() => {
    if (typeof document === "undefined") return;
    if (shouldFocusApprovalCardOnMount(document.activeElement, document.body)) {
      cardRef.current?.focus();
    }
  }, []);

  // Registers thread-scoped Escape dismissal below Mod+F search (priority 20) and above global handlers.
  useShortcut(
    "close-view",
    (event) => {
      if (
        !shouldEscapeDismissApproval({
          defaultPrevented: event.defaultPrevented,
          isComposing: isImeComposing(event),
          submitting,
          blockingModalOpen: isBlockingModalOpen(),
          target: event.target,
          composedPath: event.composedPath(),
        })
      ) {
        return false;
      }
      onRespond({ type: "dismiss" });
      return true;
    },
    {
      scope: "thread",
      priority: 19,
      allowWhenModalOpen: false,
      containerRef: cardRef,
      enabled: !compact,
    },
  );

  const elicitationUrl = request.url?.trim() || null;
  const redactedFieldCount = request.redactedFieldCount ?? 0;
  const rawSummary = summarizeApprovalRequest(request.title, request.detail);
  const summary = elicitationUrl
    ? { ...rawSummary, impactKind: "network" as const }
    : rawSummary;
  const commandRulePattern = extractCommandRulePattern(
    request.title,
    request.detail,
    request.command,
  );
  const allowRuleUnsafe = commandRulePattern
    ? hasUnsafeShellSyntaxForAllowRule(commandRulePattern)
    : false;
  const allowOnceOptionId = selectAllowOnceOptionId(request.options);
  const denyOptionId = selectDenyOptionId(request.options);
  const boundedSelectedIndex =
    request.options.length === 0 || selectedIndex < 0
      ? -1
      : Math.min(selectedIndex, request.options.length - 1);

  const focusOptionAt = (nextIndex: number) => {
    setSelectedIndex(nextIndex);
    optionRefs.current[nextIndex]?.focus();
  };

  const submitOption = (option: InteractionOption) => {
    if (submitting) return;
    onRespond({ type: "choose", optionId: option.id });
  };

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    const target = event.target as HTMLElement | null;
    const inOptionsOrRoot =
      target === cardRef.current ||
      target?.closest('[data-approval-options="true"]') !== null;
    if (
      inOptionsOrRoot &&
      !event.shiftKey &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      /^[1-9]$/.test(event.key)
    ) {
      const matched = request.options[Number.parseInt(event.key, 10) - 1];
      if (matched) {
        event.preventDefault();
        submitOption(matched);
        return;
      }
    }
    if (event.key === "ArrowDown" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt(
        boundedSelectedIndex < 0
          ? 0
          : (boundedSelectedIndex + 1) % request.options.length,
      );
    } else if (event.key === "ArrowUp" && request.options.length > 0) {
      event.preventDefault();
      focusOptionAt(
        boundedSelectedIndex < 0
          ? request.options.length - 1
          : (boundedSelectedIndex - 1 + request.options.length) %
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
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
        <ApprovalCardHeader
          request={request}
          summary={summary}
          queueCount={queueCount}
          submitting={submitting}
          onDismiss={() => onRespond({ type: "dismiss" })}
        />
        <ApprovalCardPayload
          summary={summary}
          elicitationUrl={elicitationUrl}
          redactedFieldCount={redactedFieldCount}
          showRawDetail={showRawDetail}
          onShowRawDetailChange={setShowRawDetail}
        />
      </div>

      <div
        data-approval-options="true"
        className="flex shrink-0 flex-col gap-1"
      >
        {request.options.map((option, index) => (
          <Pressable
            key={option.id}
            ref={(node) => {
              optionRefs.current[index] = node;
            }}
            type="button"
            disabled={submitting}
            onFocus={() => setSelectedIndex(index)}
            onClick={() => submitOption(option)}
            className={cn(
              optionRowVariants({
                tone: classifyApprovalOptionTone(option),
                highlighted: index === boundedSelectedIndex,
              }),
            )}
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
        ))}
      </div>

      {onSaveCommandRule && commandRulePattern && (
        <ApprovalRuleActionBar
          commandRulePattern={commandRulePattern}
          targetSummary={summary.targetSummary}
          allowOnceOptionId={allowOnceOptionId}
          denyOptionId={denyOptionId}
          allowRuleUnsafe={allowRuleUnsafe}
          submitting={submitting}
          onSaveCommandRule={onSaveCommandRule}
        />
      )}

      {errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={errorMessage}
        />
      )}

      {submitting && (
        <div className="flex shrink-0 items-center gap-1.5 text-xs text-foreground">
          <AppSpinner className="size-3" />
          <span>{t("thread.interactionSubmitting")}</span>
        </div>
      )}
    </section>
  );
}
