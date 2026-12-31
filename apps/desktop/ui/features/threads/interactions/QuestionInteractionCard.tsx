/**
 * Docked multi-question card supporting single-select, multi-select,
 * custom free-text answers, per-question masked sensitive input, draft retention, and verbatim option IDs.
 */

import type {
  InteractionReply,
  InteractionRequest,
  Question,
} from "@pamu/contracts";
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
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import {
  AppCheckbox,
  AppInputGroup,
  AppInputGroupInput,
  AppTextarea,
  InputGroupAddon,
} from "@/components/FormField";
import { AppSpinner } from "@/components/Spinner";
import { StatusAlert } from "@/components/StatusAlert";
import { StatusBadge } from "@/components/StatusBadge";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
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
  "inline-flex h-6 min-w-6 items-center justify-center gap-1 rounded-md border px-2 text-xs transition-colors",
  {
    variants: {
      state: {
        active: "border-primary/40 bg-selected font-medium text-foreground",
        answered:
          "border-success/30 bg-success-surface text-success-surface-foreground",
        idle: "border-border-subtle bg-surface text-muted-foreground hover:bg-surface-hover hover:text-foreground",
      },
    },
    defaultVariants: { state: "idle" },
  },
);

const questionOptionRowVariants = cva(
  "flex w-full cursor-pointer items-start gap-3 rounded-xl px-3 py-2 text-left text-base transition-colors has-focus-visible:ring-2 has-focus-visible:ring-ring has-data-disabled:pointer-events-none has-data-disabled:opacity-50",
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

// Renders selectable single- or multi-choice rows using CLI-owned RadioGroup and AppCheckbox primitives.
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
  const groupId = useId();

  if (question.multiple) {
    return (
      <fieldset
        aria-label={question.prompt}
        className="m-0 flex min-w-0 flex-col gap-1 border-0 p-0"
      >
        {question.options.map((option) => {
          const selected = selectedOptionIds.includes(option.id);
          const itemId = `${groupId}-${option.id}`;
          return (
            <label
              key={option.id}
              htmlFor={itemId}
              className={cn(questionOptionRowVariants({ selected }))}
            >
              <AppCheckbox
                id={itemId}
                checked={selected}
                disabled={submitting}
                onCheckedChange={() => onToggleOption(option.id)}
                className="mt-0.5 shrink-0 focus-visible:border-control-border focus-visible:ring-0 data-checked:focus-visible:border-primary"
              />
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
            </label>
          );
        })}
      </fieldset>
    );
  }

  return (
    <RadioGroup
      value={selectedOptionIds[0] ?? ""}
      onValueChange={(nextValue) => {
        if (typeof nextValue === "string" && nextValue) {
          onToggleOption(nextValue);
        }
      }}
      aria-label={question.prompt}
      className="flex flex-col gap-1"
    >
      {question.options.map((option) => {
        const selected = selectedOptionIds.includes(option.id);
        const itemId = `${groupId}-${option.id}`;
        return (
          <label
            key={option.id}
            htmlFor={itemId}
            className={cn(questionOptionRowVariants({ selected }))}
          >
            <RadioGroupItem
              id={itemId}
              value={option.id}
              disabled={submitting}
              className="mt-0.5 shrink-0 focus-visible:border-control-border focus-visible:ring-0 data-checked:focus-visible:border-primary"
            />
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
          </label>
        );
      })}
    </RadioGroup>
  );
}

// Renders either a masked secret input or multiline textarea for free-text question responses.
function QuestionCustomTextInput({
  question,
  customText,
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
  return (
    <div className="flex flex-col gap-1">
      {question.sensitive ? (
        <AppInputGroup className="h-auto rounded-lg px-1.5 py-0.5">
          <AppInputGroupInput
            type={isCurrentRevealed ? "text" : "password"}
            autoComplete="off"
            spellCheck={false}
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
              aria-pressed={isCurrentRevealed}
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
          className="min-h-0 w-full resize-none rounded-lg px-3 py-2 text-sm text-foreground placeholder:text-subtle-foreground md:text-sm"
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
          size="sm"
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

// Renders the question card heading, step counter, queue badge, and dismiss control.
function QuestionCardHeader({
  request,
  currentIndex,
  questionCount,
  queueCount,
  submitting,
  onDismiss,
}: {
  request: QuestionRequest;
  currentIndex: number;
  questionCount: number;
  queueCount: number;
  submitting: boolean;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <HelpCircle className="size-4 shrink-0 text-info-surface-foreground" />
        <span className="text-base font-medium text-foreground">
          {t("thread.questionCardTitle")}
        </span>
        {request.subagentOrigin && (
          <SubagentOriginBadge origin={request.subagentOrigin} />
        )}
        {questionCount > 1 && (
          <span className="font-mono text-xs tabular-nums text-muted-foreground">
            {t("thread.questionStepProgress", {
              current: currentIndex + 1,
              total: questionCount,
            })}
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
        <span>{t("thread.questionDismissAction")}</span>
      </Button>
    </div>
  );
}

// Renders the active question prompt, option list, text field, and validation feedback.
function QuestionActiveBody({
  question,
  selectedOptionIds,
  customText,
  isCurrentRevealed,
  currentValidation,
  submitting,
  onToggleOption,
  onTextChange,
  onKeyDown,
  onCompositionStart,
  onCompositionEnd,
  onToggleReveal,
}: {
  question: Question;
  selectedOptionIds: string[];
  customText: string;
  isCurrentRevealed: boolean;
  currentValidation: ReturnType<typeof validateQuestionDraft>;
  submitting: boolean;
  onToggleOption: (optionId: string) => void;
  onTextChange: (text: string) => void;
  onKeyDown: (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onToggleReveal: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="-mx-2 -my-1 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-2 py-1">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-base font-medium leading-snug text-foreground">
          {question.prompt}
        </p>
        {!question.required && (
          <span className="text-xs text-muted-foreground">
            {t("thread.questionOptionalHint")}
          </span>
        )}
        {question.sensitive && (
          <StatusBadge tone="warning">
            {t("thread.questionSensitiveHint")}
          </StatusBadge>
        )}
      </div>
      {question.options.length > 0 && (
        <QuestionOptionsList
          question={question}
          selectedOptionIds={selectedOptionIds}
          submitting={submitting}
          onToggleOption={onToggleOption}
        />
      )}
      {question.allowsText && (
        <QuestionCustomTextInput
          question={question}
          customText={customText}
          isCurrentRevealed={isCurrentRevealed}
          submitting={submitting}
          onTextChange={onTextChange}
          onKeyDown={onKeyDown}
          onCompositionStart={onCompositionStart}
          onCompositionEnd={onCompositionEnd}
          onToggleReveal={onToggleReveal}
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
      className="flex max-h-[min(72dvh,42rem)] flex-col gap-3 overflow-hidden rounded-2xl border border-border bg-popover p-3"
    >
      <QuestionCardHeader
        request={request}
        currentIndex={currentIndex}
        questionCount={questions.length}
        queueCount={queueCount}
        submitting={submitting}
        onDismiss={() => onRespond({ type: "dismiss" })}
      />

      {questions.length > 1 && (
        <nav
          aria-label={t("thread.questionStepsAria")}
          className="flex flex-wrap items-center gap-1.5"
        >
          {questions.map((question, index) => {
            const answered = isQuestionAnswered(question, draft[question.id]);
            const stepState =
              index === currentIndex
                ? "active"
                : answered
                  ? "answered"
                  : "idle";
            const label = t(
              answered
                ? "thread.questionStepAnsweredLabel"
                : "thread.questionStepLabel",
              { index: index + 1, prompt: question.prompt },
            );
            return (
              <Pressable
                key={question.id}
                type="button"
                aria-label={label}
                aria-current={index === currentIndex ? "step" : undefined}
                disabled={submitting}
                onClick={() => setStepIndex(index)}
                className={cn(stepPillVariants({ state: stepState }))}
              >
                <span>{index + 1}</span>
                {answered && <Check aria-hidden="true" className="size-3" />}
              </Pressable>
            );
          })}
        </nav>
      )}

      <QuestionActiveBody
        question={currentQuestion}
        selectedOptionIds={selectedOptionIds}
        customText={customText}
        isCurrentRevealed={isCurrentRevealed}
        currentValidation={currentValidation}
        submitting={submitting}
        onToggleOption={handleToggleOption}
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
