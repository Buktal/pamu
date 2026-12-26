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
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppInputGroup,
  AppInputGroupInput,
  AppTextarea,
  InputGroupAddon,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { localizeElicitationOption } from "@/i18n";
import { createImeCompositionGuard, isSubmitEnterBlocked } from "@/lib/ime";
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
          "border-success/30 bg-success-surface text-success-surface-foreground",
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

type QuestionItem = QuestionRequest["questions"][number];

// Renders selectable single- or multi-choice rows with keyboard ArrowUp/ArrowDown navigation and proper ARIA roles.
function QuestionOptionsList({
  question,
  selectedOptionIds,
  submitting,
  onToggleOption,
}: {
  question: QuestionItem;
  selectedOptionIds: readonly string[];
  submitting: boolean;
  onToggleOption: (optionId: string) => void;
}) {
  const { t } = useTranslation();
  const optionRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const handleOptionKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    currentIdx: number,
  ) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const count = question.options.length;
    if (count === 0) return;
    const nextIdx =
      event.key === "ArrowDown"
        ? (currentIdx + 1) % count
        : currentIdx <= 0
          ? count - 1
          : currentIdx - 1;
    event.preventDefault();
    optionRefs.current[nextIdx]?.focus();
  };

  const optionItems = question.options.map((option, index) => {
    const selected = selectedOptionIds.includes(option.id);
    return (
      <Pressable
        key={option.id}
        ref={(node) => {
          optionRefs.current[index] = node;
        }}
        type="button"
        role={question.multiple ? undefined : "radio"}
        aria-checked={question.multiple ? undefined : selected}
        aria-pressed={question.multiple ? selected : undefined}
        disabled={submitting}
        onKeyDown={(event) => handleOptionKeyDown(event, index)}
        onClick={() => onToggleOption(option.id)}
        className={cn(questionOptionRowVariants({ selected }))}
      >
        <span
          className={cn(
            questionOptionIndicatorVariants({
              multiple: question.multiple,
              selected,
            }),
          )}
        >
          {selected && <Check className="size-3" />}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium">
            {localizeElicitationOption(option.label, t)}
          </span>
          {option.description && (
            <span className="text-sm text-muted-foreground">
              {option.description}
            </span>
          )}
        </span>
      </Pressable>
    );
  });

  if (question.multiple) {
    return (
      <fieldset
        aria-label={question.prompt}
        className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0"
      >
        {optionItems}
      </fieldset>
    );
  }

  return (
    <div
      role="radiogroup"
      aria-label={question.prompt}
      className="flex flex-col gap-1"
    >
      {optionItems}
    </div>
  );
}

// Renders either a masked secret input or multiline textarea for free-text question responses.
function QuestionCustomTextInput({
  question,
  customText,
  isTextModeActive,
  isCurrentRevealed,
  submitting,
  onTextChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onToggleReveal,
}: {
  question: QuestionItem;
  customText: string;
  isTextModeActive: boolean;
  isCurrentRevealed: boolean;
  submitting: boolean;
  onTextChange: (text: string) => void;
  onKeyDown: (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => void;
  onCompositionStart?: () => void;
  onCompositionEnd?: () => void;
  onToggleReveal: () => void;
}) {
  const { t } = useTranslation();
  const hasActiveTextBorder = isTextModeActive && customText.trim().length > 0;
  return (
    <div className="flex flex-col gap-1">
      {question.options.length > 0 && (
        <span className="text-xs text-muted-foreground">
          {t("thread.questionCustomInputLabel")}
        </span>
      )}
      {question.sensitive ? (
        <AppInputGroup
          className={cn(
            "h-auto rounded-xl bg-surface px-1.5 py-0.5",
            hasActiveTextBorder ? "border-foreground" : "border-border-subtle",
          )}
        >
          <AppInputGroupInput
            type={isCurrentRevealed ? "text" : "password"}
            value={customText}
            disabled={submitting}
            onCompositionStart={onCompositionStart}
            onCompositionEnd={onCompositionEnd}
            onChange={(event) => onTextChange(event.target.value)}
            onKeyDown={onKeyDown}
            placeholder={t("thread.questionSensitivePlaceholder")}
            aria-label={question.prompt}
            className="text-sm placeholder:text-subtle-foreground"
          />
          <InputGroupAddon align="inline-end">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              disabled={submitting}
              aria-label={
                isCurrentRevealed
                  ? t("thread.questionHideSecret")
                  : t("thread.questionShowSecret")
              }
              onClick={onToggleReveal}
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
        <AppTextarea
          rows={2}
          value={customText}
          disabled={submitting}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onChange={(event) => onTextChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={t("thread.questionCustomInputPlaceholder")}
          aria-label={question.prompt}
          className={cn(
            "min-h-0 w-full resize-none rounded-xl bg-surface px-3 py-2 text-sm text-foreground placeholder:text-subtle-foreground focus-visible:border-border-hover focus-visible:ring-2 focus-visible:ring-ring/50 md:text-sm",
            hasActiveTextBorder ? "border-foreground" : "border-border-subtle",
          )}
        />
      )}
    </div>
  );
}

// Renders step navigation, answered-count status, and submit actions at the bottom of the question card.
function QuestionCardFooter({
  questionCount,
  currentIndex,
  isLastStep,
  answeredCount,
  submitting,
  canSubmit,
  onPrev,
  onNext,
  onSubmit,
}: {
  questionCount: number;
  currentIndex: number;
  isLastStep: boolean;
  answeredCount: number;
  submitting: boolean;
  canSubmit: boolean;
  onPrev: () => void;
  onNext: () => void;
  onSubmit: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 pt-0.5">
      <span className="text-xs text-muted-foreground">
        {submitting ? (
          <span className="inline-flex items-center gap-1.5 text-foreground">
            <AppSpinner className="size-3" />
            <span>{t("thread.interactionSubmitting")}</span>
          </span>
        ) : (
          t("thread.questionAnsweredProgress", {
            answered: answeredCount,
            total: questionCount,
          })
        )}
      </span>

      <div className="flex items-center gap-1.5">
        {questionCount > 1 && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting || currentIndex === 0}
              onClick={onPrev}
              className="gap-1"
            >
              <ChevronLeft />
              <span>{t("thread.questionPrevAction")}</span>
            </Button>
            {!isLastStep && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={submitting}
                onClick={onNext}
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
          size="default"
          disabled={!canSubmit}
          onClick={onSubmit}
          className="gap-1.5"
        >
          {submitting && <AppSpinner />}
          <span>{t("thread.questionSubmitAction")}</span>
        </Button>
      </div>
    </div>
  );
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
  const imeGuardRef = useRef(createImeCompositionGuard());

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

  const handleToggleOption = (optionId: string) => {
    if (submitting) return;
    onDraftChange({
      ...draft,
      [currentQuestion.id]: toggleQuestionOption(
        currentQuestion,
        currentAnswer,
        optionId,
      ),
    });
  };

  const handleTextChange = (text: string) => {
    if (submitting) return;
    onDraftChange({
      ...draft,
      [currentQuestion.id]: updateQuestionText(
        currentQuestion,
        currentAnswer,
        text,
      ),
    });
  };

  const handleSubmit = () => {
    if (submitting) return;
    const reply = buildQuestionInteractionReply(questions, draft);
    if (reply) onRespond(reply);
  };

  const handleInputKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    if (isImeComposing(event.nativeEvent) || submitting) return;
    if (event.key === "Enter" && !event.shiftKey) {
      if (isSubmitEnterBlocked(event.nativeEvent, imeGuardRef.current)) return;
      event.preventDefault();
      if (!isLastStep && isQuestionAnswered(currentQuestion, currentAnswer)) {
        setStepIndex((index) => Math.min(questions.length - 1, index + 1));
      } else if (canSubmit) {
        handleSubmit();
      }
    } else if (event.key === "Escape") {
      if (imeGuardRef.current.isComposingOrRecentlyEnded()) return;
      event.preventDefault();
      event.stopPropagation();
      onRespond({ type: "dismiss" });
    }
  };

  const handleCardKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (
      isImeComposing(event.nativeEvent) ||
      imeGuardRef.current.isComposingOrRecentlyEnded() ||
      submitting
    ) {
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onRespond({ type: "dismiss" });
    }
  };

  return (
    <section
      aria-label={t("thread.questionCardTitle")}
      onKeyDown={handleCardKeyDown}
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3 shadow-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <HelpCircle className="size-4 shrink-0 text-info-surface-foreground" />
          <span className="text-base font-medium text-foreground">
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
                aria-current={index === currentIndex ? "step" : undefined}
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

      <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain pr-1 [scrollbar-gutter:stable]">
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
          <QuestionOptionsList
            question={currentQuestion}
            selectedOptionIds={selectedOptionIds}
            submitting={submitting}
            onToggleOption={handleToggleOption}
          />
        )}

        {currentQuestion.allowsText && (
          <QuestionCustomTextInput
            question={currentQuestion}
            customText={customText}
            isTextModeActive={isTextModeActive}
            isCurrentRevealed={isCurrentRevealed}
            submitting={submitting}
            onTextChange={handleTextChange}
            onKeyDown={handleInputKeyDown}
            onCompositionStart={() => imeGuardRef.current.onCompositionStart()}
            onCompositionEnd={() => imeGuardRef.current.onCompositionEnd()}
            onToggleReveal={() =>
              setRevealedByQuestionId((prev) => ({
                ...prev,
                [currentQuestion.id]: !isCurrentRevealed,
              }))
            }
          />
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

      <QuestionCardFooter
        questionCount={questions.length}
        currentIndex={currentIndex}
        isLastStep={isLastStep}
        answeredCount={answeredCount}
        submitting={submitting}
        canSubmit={canSubmit}
        onPrev={() => setStepIndex((index) => Math.max(0, index - 1))}
        onNext={() =>
          setStepIndex((index) => Math.min(questions.length - 1, index + 1))
        }
        onSubmit={handleSubmit}
      />
    </section>
  );
}
