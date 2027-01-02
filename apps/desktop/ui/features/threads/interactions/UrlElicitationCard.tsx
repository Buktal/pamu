/**
 * Docked URL-mode MCP elicitation card displaying the verified destination host and full URL,
 * complete multi-line server instructions, localized actions, and a two-step open-then-confirm guard.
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
  ExternalLink,
  EyeOff,
  Globe,
  ShieldAlert,
  X,
} from "lucide-react";
import { type RefObject, useEffect, useRef, useState } from "react";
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
import { localizeElicitationOption, parseMcpConfirmationTitle } from "@/i18n";
import { isImeComposing, useShortcut } from "@/lib/shortcuts";
import { appToast, isBlockingModalOpen } from "@/state";
import {
  classifyApprovalOptionTone,
  shouldEscapeDismissApproval,
  shouldFocusApprovalCardOnMount,
} from "./interactionModel";
import { SubagentOriginBadge } from "./SubagentOriginBadge";
import {
  isUrlElicitationConfirmOption,
  summarizeUrlElicitationRequest,
  type UrlElicitationSummary,
} from "./urlElicitationModel";

type ApprovalRequest = Extract<InteractionRequest, { kind: "approval" }>;

interface UrlElicitationCardProps {
  request: ApprovalRequest;
  elicitationUrl: string;
  queueCount: number;
  submitting: boolean;
  errorMessage: string | null;
  compact?: boolean;
  onRespond: (reply: InteractionReply) => void;
}

const urlOptionRowVariants = cva(
  "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      emphasis: {
        primary: "bg-primary text-primary-foreground hover:bg-primary-hover",
        subdued: "text-muted-foreground hover:bg-hover hover:text-foreground",
        deny: "text-foreground hover:bg-destructive-surface hover:text-destructive-surface-foreground",
        neutral: "text-foreground hover:bg-hover",
      },
      highlighted: {
        true: "bg-selected",
        false: "",
      },
    },
    compoundVariants: [
      {
        emphasis: "primary",
        highlighted: true,
        className: "bg-primary-hover",
      },
    ],
    defaultVariants: {
      emphasis: "neutral",
      highlighted: false,
    },
  },
);

// Renders the localized external confirmation heading, optional MCP server label, queue count, and dismiss control.
function UrlElicitationHeader({
  request,
  serverLabel,
  queueCount,
  submitting,
  onDismiss,
}: {
  request: ApprovalRequest;
  serverLabel: string | null;
  queueCount: number;
  submitting: boolean;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ShieldAlert className="size-4 shrink-0 text-warning-surface-foreground" />
        <span className="text-base font-medium text-foreground">
          {t("thread.urlElicitationCardTitle")}
        </span>
        {request.subagentOrigin && (
          <SubagentOriginBadge origin={request.subagentOrigin} />
        )}
        {serverLabel && (
          <span
            data-testid="url-elicitation-server"
            className="font-mono text-xs text-muted-foreground"
          >
            {serverLabel}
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

// Renders the complete multi-line server message, destination host and full URL, Open link CTA,
// step guidance, redacted-field notice, and collapsible raw detail.
function UrlElicitationPayload({
  summary,
  hasOpenedUrl,
  submitting,
  redactedFieldCount,
  showRawDetail,
  openUrlButtonRef,
  onOpenLink,
  onShowRawDetailChange,
}: {
  summary: UrlElicitationSummary;
  hasOpenedUrl: boolean;
  submitting: boolean;
  redactedFieldCount: number;
  showRawDetail: boolean;
  openUrlButtonRef: RefObject<HTMLButtonElement | null>;
  onOpenLink: () => void;
  onShowRawDetailChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const hostDisplay = summary.origin ?? summary.host;

  return (
    <div className="flex flex-col gap-2.5 rounded-xl bg-surface-recessed px-3 py-2.5">
      {summary.message && (
        <p
          data-testid="url-elicitation-message"
          className="whitespace-pre-line text-sm leading-relaxed text-foreground"
        >
          {summary.message}
        </p>
      )}

      <div
        className={cn(
          "flex flex-col gap-1.5",
          summary.message && "border-t border-border-subtle pt-2",
        )}
      >
        {hostDisplay && (
          <div className="flex min-w-0 items-center gap-1.5">
            <Globe className="size-3.5 shrink-0 text-muted-foreground" />
            <span
              data-testid="url-elicitation-host"
              className="truncate font-mono text-sm font-medium text-foreground"
            >
              {hostDisplay}
            </span>
          </div>
        )}
        <code
          data-testid="url-elicitation-url"
          className="pamu-code-body block overflow-x-auto break-all font-mono text-xs text-muted-foreground"
        >
          {summary.url}
        </code>

        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button
            ref={openUrlButtonRef}
            type="button"
            variant={hasOpenedUrl ? "outline" : "default"}
            size="sm"
            disabled={submitting}
            data-testid="approval-open-url-button"
            onClick={onOpenLink}
            className="gap-1.5"
          >
            <ExternalLink className="size-3.5" />
            <span>{t("thread.approvalOpenExternalLink")}</span>
          </Button>
          <span
            data-testid="url-elicitation-step-guidance"
            className="text-xs text-muted-foreground"
          >
            {hasOpenedUrl
              ? t("thread.urlElicitationStepAfterOpen")
              : t("thread.urlElicitationStepBeforeOpen")}
          </span>
        </div>
      </div>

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

// Renders one pending URL-mode MCP elicitation request with a two-step open-then-confirm flow.
export function UrlElicitationCard({
  request,
  elicitationUrl,
  queueCount,
  submitting,
  errorMessage,
  compact = false,
  onRespond,
}: UrlElicitationCardProps) {
  const { t } = useTranslation();
  const [openedRequestId, setOpenedRequestId] = useState<string | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const [showRawDetail, setShowRawDetail] = useState(false);
  const cardRef = useRef<HTMLElement | null>(null);
  const openUrlButtonRef = useRef<HTMLButtonElement | null>(null);
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // Focuses the card on mount (handing off cleanly from the exiting thread composer)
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

  const hasOpenedUrl = openedRequestId === request.id;
  const redactedFieldCount = request.redactedFieldCount ?? 0;
  const summary = summarizeUrlElicitationRequest(
    request.detail,
    elicitationUrl,
  );
  const parsedTitle = parseMcpConfirmationTitle(request.title);
  const serverLabel = parsedTitle.serverName ?? parsedTitle.customTitle;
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

  const handleOpenLink = () => {
    if (submitting) return;
    setOpenedRequestId(request.id);
    void openExternalUrl(elicitationUrl).catch((error) => {
      appToast.errorFromUnknown(error, "errors.openExternalUrlFailed");
    });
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
        if (!hasOpenedUrl && isUrlElicitationConfirmOption(matched)) {
          openUrlButtonRef.current?.focus();
          return;
        }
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
      data-url-elicitation-opened={hasOpenedUrl ? "true" : "false"}
      aria-label={t("thread.urlElicitationCardTitle")}
      onKeyDown={handleCardKeyDown}
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3 outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
        <UrlElicitationHeader
          request={request}
          serverLabel={serverLabel}
          queueCount={queueCount}
          submitting={submitting}
          onDismiss={() => onRespond({ type: "dismiss" })}
        />
        <UrlElicitationPayload
          summary={summary}
          hasOpenedUrl={hasOpenedUrl}
          submitting={submitting}
          redactedFieldCount={redactedFieldCount}
          showRawDetail={showRawDetail}
          openUrlButtonRef={openUrlButtonRef}
          onOpenLink={handleOpenLink}
          onShowRawDetailChange={setShowRawDetail}
        />
      </div>

      <div
        data-approval-options="true"
        className="flex shrink-0 flex-col gap-1"
      >
        {!hasOpenedUrl && (
          <p className="px-1 pb-0.5 text-xs text-subtle-foreground">
            {t("thread.urlElicitationAlreadyCompletedHint")}
          </p>
        )}
        {request.options.map((option, index) => {
          const isConfirm = isUrlElicitationConfirmOption(option);
          const tone = classifyApprovalOptionTone(option);
          const emphasis = isConfirm
            ? hasOpenedUrl
              ? "primary"
              : "subdued"
            : tone === "deny"
              ? "deny"
              : "neutral";
          const showShortcutNumber = hasOpenedUrl || !isConfirm;
          return (
            <Pressable
              key={option.id}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              type="button"
              data-option-id={option.id}
              disabled={submitting}
              onFocus={() => setSelectedIndex(index)}
              onClick={() => submitOption(option)}
              className={cn(
                urlOptionRowVariants({
                  emphasis,
                  highlighted: index === boundedSelectedIndex,
                }),
              )}
            >
              <span
                className={cn(
                  "w-5 shrink-0 font-mono text-sm font-medium",
                  emphasis === "primary"
                    ? "text-primary-foreground/80"
                    : "text-muted-foreground",
                )}
              >
                {showShortcutNumber ? `${index + 1}.` : "·"}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-base font-medium">
                  {localizeElicitationOption(option.label, t)}
                </span>
                {option.description && (
                  <span
                    className={cn(
                      "text-sm",
                      emphasis === "primary"
                        ? "text-primary-foreground/80"
                        : "text-muted-foreground",
                    )}
                  >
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

      {submitting && (
        <div className="flex shrink-0 items-center gap-1.5 text-xs text-foreground">
          <AppSpinner className="size-3" />
          <span>{t("thread.interactionSubmitting")}</span>
        </div>
      )}
    </section>
  );
}
