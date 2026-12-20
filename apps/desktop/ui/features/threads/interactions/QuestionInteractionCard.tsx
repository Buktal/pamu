/**
 * Docked multi-question card supporting single-select, multi-select,
 * custom free-text answers, per-question masked sensitive input, draft retention, and verbatim option IDs.
 */

import type { InteractionReply, InteractionRequest } from "@pamu/contracts";
import { cva } from "class-variance-authority";
import { cn } from "cn";
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  HelpCircle,
  X,
} from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  InputGroupAddon,
} from "@/components/FormField";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { Textarea } from "@/components/ui/textarea";
import { isImeComposing } from "@/lib/shortcuts";
import {
  areAllQuestionsAnswered,
  buildQuestionInteractionReply,
  countAnsweredQuestions,
  isQuestionAnswered,
  type QuestionRequestDraft,
  toggleQuestionOption,
  updateQuestionText,
  validateQuestionDraft,
} from "./interactionModel";
import { SubagentOriginBadge } from "./SubagentOriginBadge";

type QuestionRequest = Extract<InteractionRequest, { kind: "question" }>;

const stepPillVariants = cva(
  "inline-flex h-6 items-center gap-1 rounded-md border px-2 text-xs transition-colors",
  {
    variants: {
      state: {
        active: "border-foreground bg-selected font-medium text-foreground",
        answered:
          "border-success bg-success-surface text-success-surface-foreground",
        idle: "border-border-subtle bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      },
    },
    defaultVariants: { state: "idle" },
  },
);

const questionOptionRowVariants = cva(
  "flex w-full items-start gap-3 rounded-xl px-3 py-2 text-left text-base transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
  {
    variants: {
      selected: {
        true: "bg-selected text-foreground",
        false: "text-foreground hover:bg-hover",
      },
    },
    defaultVariants: { selected: false },
  },
);

const questionOptionIndicatorVariants = cva(
  "mt-0.5 flex size-4 shrink-0 items-center justify-center border",
  {
    variants: {
      multiple: {
        true: "rounded-sm",
        false: "rounded-full",
      },
      selected: {
        true: "border-primary bg-primary text-primary-foreground",
        false: "border-border bg-surface",
      },
    },
    defaultVariants: {
      multiple: false,
      selected: false,
    },
  },
);

interface QuestionInteractionCardProps {
  request: QuestionRequest;
  queueCount: number;
  draft: QuestionRequestDraft;
  submitting: boolean;
  errorMessage: string | null;
  onDraftChange: (nextDraft: QuestionRequestDraft) => void;
  onRespond: (reply: InteractionReply) => void;
}

// Renders one pending multi-question interaction docked above the thread composer.
export function QuestionInteractionCard({
  request,
  queueCount,
  draft,
  submitting,
  errorMessage,
  onDraftChange,
  onRespond,
}: QuestionInteractionCardProps) {
  const { t } = useTranslation();
  const [stepIndex, setStepIndex] = useState(0);
  const [revealedByQuestionId, setRevealedByQuestionId] = useState<
    Record<string, boolean>
  >({});

  const questions = request.questions;
  const currentIndex =
    questions.length === 0 ? 0 : Math.min(stepIndex, questions.length - 1);
  const currentQuestion = questions[currentIndex];
  const answeredCount = countAnsweredQuestions(questions, draft);
  const canSubmit = !submitting && areAllQuestionsAnswered(questions, draft);

  if (!currentQuestion) return null;

  const currentAnswer = draft[currentQuestion.id];
  const currentValidation = validateQuestionDraft(
    currentQuestion,
    currentAnswer,
  );
  const selectedOptionIds =
    currentAnswer?.mode === "choices" ? currentAnswer.optionIds : [];
  const customText = currentAnswer?.text ?? "";
  const isTextModeActive =
    currentAnswer?.mode === "text" || currentQuestion.options.length === 0;
  const isLastStep = currentIndex === questions.length - 1;
  const isCurrentRevealed = revealedByQuestionId[currentQuestion.id] === true;

  // Toggles an option for the current question and persists the updated draft.
  const handleToggleOption = (optionId: string) => {
    if (submitting) return;
    const nextAnswer = toggleQuestionOption(
      currentQuestion,
      currentAnswer,
      optionId,
    );
    onDraftChange({ ...draft, [currentQuestion.id]: nextAnswer });
  };

  // Updates custom free-text input for the current question.
  const handleTextChange = (text: string) => {
    if (submitting) return;
    const nextAnswer = updateQuestionText(currentQuestion, currentAnswer, text);
    onDraftChange({ ...draft, [currentQuestion.id]: nextAnswer });
  };

  // Builds and submits the validated multi-question reply with verbatim IDs.
  const handleSubmit = () => {
    if (submitting) return;
    const reply = buildQuestionInteractionReply(questions, draft);
    if (!reply) return;
    onRespond(reply);
  };

  // Advances to next question or submits on Enter while yielding to IME composition.
  const handleInputKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      if (!isLastStep && isQuestionAnswered(currentQuestion, currentAnswer)) {
        setStepIndex((index) => Math.min(questions.length - 1, index + 1));
      } else if (canSubmit) {
        handleSubmit();
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onRespond({ type: "dismiss" });
    }
  };

  return (
    <section
      aria-label={t("thread.questionCardTitle")}
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <HelpCircle className="size-4 shrink-0 text-info" />
          <span className="text-sm font-semibold text-foreground">
            {t("thread.questionCardTitle")}
          </span>
          {request.subagentOrigin && (
            <SubagentOriginBadge origin={request.subagentOrigin} />
          )}
          {questions.length > 1 && (
            <StatusBadge tone="info">
              {t("thread.questionStepProgress", {
                current: currentIndex + 1,
                total: questions.length,
              })}
            </StatusBadge>
          )}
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
          <span>{t("thread.questionDismissAction")}</span>
        </Button>
      </div>

      {questions.length > 1 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {questions.map((question, index) => {
            const answered = isQuestionAnswered(question, draft[question.id]);
            const stepState =
              index === currentIndex
                ? "active"
                : answered
                  ? "answered"
                  : "idle";
            return (
              <Pressable
                key={question.id}
                type="button"
                disabled={submitting}
                onClick={() => setStepIndex(index)}
                className={cn(stepPillVariants({ state: stepState }))}
              >
                <span>{index + 1}</span>
                {answered && <Check className="size-3" />}
              </Pressable>
            );
          })}
        </div>
      )}

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pr-1">
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-base font-medium leading-snug text-foreground">
            {currentQuestion.prompt}
          </p>
          <StatusBadge tone="neutral" className="font-normal">
            {currentQuestion.options.length === 0
              ? t("thread.questionTextHint")
              : currentQuestion.multiple
                ? t("thread.questionMultiHint")
                : t("thread.questionSingleHint")}
          </StatusBadge>
          {!currentQuestion.required && (
            <StatusBadge tone="neutral" className="font-normal">
              {t("thread.questionOptionalHint")}
            </StatusBadge>
          )}
          {currentQuestion.sensitive && (
            <StatusBadge tone="warning">
              {t("thread.questionSensitiveHint")}
            </StatusBadge>
          )}
        </div>

        {currentQuestion.options.length > 0 && (
          <div className="flex flex-col gap-1">
            {currentQuestion.options.map((option) => {
              const selected = selectedOptionIds.includes(option.id);
              return (
                <Pressable
                  key={option.id}
                  type="button"
                  disabled={submitting}
                  aria-pressed={selected}
                  onClick={() => handleToggleOption(option.id)}
                  className={cn(questionOptionRowVariants({ selected }))}
                >
                  <span
                    className={cn(
                      questionOptionIndicatorVariants({
                        multiple: currentQuestion.multiple,
                        selected,
                      }),
                    )}
                  >
                    {selected && <Check className="size-3" />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-base font-medium">
                      {option.label}
                    </span>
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
        )}

        {currentQuestion.allowsText && (
          <div className="flex flex-col gap-1">
            {currentQuestion.options.length > 0 && (
              <span className="text-xs text-muted-foreground">
                {t("thread.questionCustomInputLabel")}
              </span>
            )}
            {currentQuestion.sensitive ? (
              <AppInputGroup
                className={cn(
                  "h-auto rounded-xl bg-surface px-1.5 py-0.5",
                  isTextModeActive && customText.trim().length > 0
                    ? "border-foreground"
                    : "border-border-subtle",
                )}
              >
                <AppInputGroupInput
                  type={isCurrentRevealed ? "text" : "password"}
                  value={customText}
                  disabled={submitting}
                  onChange={(event) => handleTextChange(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                  placeholder={t("thread.questionSensitivePlaceholder")}
                  aria-label={currentQuestion.prompt}
                  className="text-sm placeholder:text-subtle-foreground"
                />
                <InputGroupAddon align="inline-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    disabled={submitting}
                    aria-label={
                      isCurrentRevealed
                        ? t("thread.questionHideSecret")
                        : t("thread.questionShowSecret")
                    }
                    onClick={() =>
                      setRevealedByQuestionId((prev) => ({
                        ...prev,
                        [currentQuestion.id]: !isCurrentRevealed,
                      }))
                    }
                    className="text-muted-foreground hover:text-foreground"
                  >
                    {isCurrentRevealed ? (
                      <EyeOff className="size-3.5" />
                    ) : (
                      <Eye className="size-3.5" />
                    )}
                  </Button>
                </InputGroupAddon>
              </AppInputGroup>
            ) : (
              <Textarea
                rows={2}
                value={customText}
                disabled={submitting}
                onChange={(event) => handleTextChange(event.target.value)}
                onKeyDown={handleInputKeyDown}
                placeholder={t("thread.questionCustomInputPlaceholder")}
                aria-label={currentQuestion.prompt}
                className={cn(
                  "min-h-0 w-full resize-none rounded-xl bg-surface px-3 py-2 text-sm text-foreground placeholder:text-subtle-foreground focus-visible:border-border-hover focus-visible:ring-0 md:text-sm dark:bg-surface",
                  isTextModeActive && customText.trim().length > 0
                    ? "border-foreground"
                    : "border-border-subtle",
                )}
              />
            )}
          </div>
        )}
        {currentValidation && (
          <StatusAlert
            tone="destructive"
            density="compact"
            data-testid="question-validation-error"
            description={
              currentValidation.params
                ? t(currentValidation.key, currentValidation.params)
                : t(currentValidation.key)
            }
          />
        )}
      </div>

      {errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          description={errorMessage}
        />
      )}

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pt-0.5">
        <span className="text-xs text-muted-foreground">
          {submitting ? (
            <span className="inline-flex items-center gap-1.5 text-foreground">
              <Spinner className="size-3" />
              <span>{t("thread.interactionSubmitting")}</span>
            </span>
          ) : (
            t("thread.questionAnsweredProgress", {
              answered: answeredCount,
              total: questions.length,
            })
          )}
        </span>

        <div className="flex items-center gap-1.5">
          {questions.length > 1 && (
            <>
              <Button
                type="button"
                variant="outline"
                size="xs"
                disabled={submitting || currentIndex === 0}
                onClick={() => setStepIndex((index) => Math.max(0, index - 1))}
                className="gap-1"
              >
                <ChevronLeft />
                <span>{t("thread.questionPrevAction")}</span>
              </Button>
              {!isLastStep && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={submitting}
                  onClick={() =>
                    setStepIndex((index) =>
                      Math.min(questions.length - 1, index + 1),
                    )
                  }
                  className="gap-1"
                >
                  <span>{t("thread.questionNextAction")}</span>
                  <ChevronRight />
                </Button>
              )}
            </>
          )}

          <Button
            type="button"
            size="xs"
            disabled={!canSubmit}
            onClick={handleSubmit}
            className="gap-1.5"
          >
            {submitting && <Spinner />}
            <span>{t("thread.questionSubmitAction")}</span>
          </Button>
        </div>
      </div>
    </section>
  );
}
