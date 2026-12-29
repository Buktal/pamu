/**
 * Unified `@pierre/diffs` `<CodeView>` wrapper shared across read-only file previews (`type: "file"`)
 * and local Git diff inspection (`type: "diff"`). Enforces semantic Light/Dark theming, automatic
 * plain-text fallback above the high-line threshold (`tokenizeMaxLength: 0`), inline review
 * annotations, and an error boundary falling back cleanly to plain monospace text on failure.
 */
import type {
  CodeViewItem,
  FileDiffMetadata,
  SupportedLanguages,
} from "@pierre/diffs";
import {
  type CodeViewAnnotationArgs,
  type CodeViewHandle,
  CodeView as PierreCodeView,
  useWorkerPool,
} from "@pierre/diffs/react";
import { cn } from "cn";
import { X } from "lucide-react";
import { type Ref, useMemo } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useResolvedThemeMode } from "@/lib/theme";
import {
  buildDiffCodeViewItem,
  buildFileCodeViewItem,
  CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
  type CodeViewReviewAnnotation,
  codeCommentPriorityBadgeClass,
  countDiffLines,
  countTextLines,
  HIGH_LINE_COUNT_THRESHOLD,
  PREFERRED_CODE_HIGHLIGHTER,
  parsePatchForCodeView,
  resolveCodeViewThemeName,
  resolveCodeViewTokenizeMaxLength,
} from "./codeViewModel";
import { CODE_VIEW_UNSAFE_CSS } from "./codeViewStyles";
import { useDiffWorkerPoolReady } from "./useDiffWorkerPoolReady";

export type { CodeViewReviewAnnotation };

export interface CodeViewFileProps {
  type: "file";
  path: string;
  content: string;
  lineCount?: number;
  lang?: SupportedLanguages;
  wrapLines?: boolean;
  showFileHeader?: boolean;
  highLineThreshold?: number;
  selectedLineRange?: { start: number; end: number } | null;
  reviewAnnotation?: (CodeViewReviewAnnotation & { lineNumber: number }) | null;
  className?: string;
  viewerRef?: Ref<
    CodeViewHandle<CodeViewReviewAnnotation | undefined, undefined>
  >;
}

export interface CodeViewDiffProps {
  type: "diff";
  patch?: string;
  fileDiff?: FileDiffMetadata;
  fileDiffs?: readonly FileDiffMetadata[];
  cacheScope?: string;
  diffStyle?: "unified" | "split";
  wrapLines?: boolean;
  showFileHeader?: boolean;
  highLineThreshold?: number;
  className?: string;
  viewerRef?: Ref<
    CodeViewHandle<CodeViewReviewAnnotation | undefined, undefined>
  >;
}

export type CodeViewProps = CodeViewFileProps | CodeViewDiffProps;

// Renders raw plain monospace text cleanly when a patch cannot be parsed or the viewer throws.
function RawCodeFallback({
  text,
  wrapLines,
  reviewAnnotation,
  className,
}: {
  text: string;
  wrapLines: boolean;
  reviewAnnotation?: (CodeViewReviewAnnotation & { lineNumber: number }) | null;
  className?: string;
}) {
  return (
    <div
      data-testid="code-view-raw-fallback"
      className={cn(
        "pamu-code-body min-h-0 flex-1 overflow-auto bg-background px-3.5 py-2.5 font-mono text-foreground",
        className,
      )}
    >
      {reviewAnnotation && (
        <ReviewAnnotationCard annotation={reviewAnnotation} />
      )}
      <pre
        className={cn(
          "m-0 font-mono",
          wrapLines ? "whitespace-pre-wrap break-words" : "whitespace-pre",
        )}
      >
        {text}
      </pre>
    </div>
  );
}

// Renders one inline review comment annotation inside `@pierre/diffs`.
function ReviewAnnotationCard({
  annotation,
}: {
  annotation: CodeViewReviewAnnotation;
}) {
  const { t } = useTranslation();
  const priorityTone = codeCommentPriorityBadgeClass(annotation.priority);
  const isHighPriority =
    annotation.priority !== undefined && annotation.priority <= 1;

  return (
    <div
      data-code-review-annotation={annotation.id}
      className="m-2 rounded-lg border border-border bg-card p-3 font-sans"
    >
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {annotation.priority !== undefined &&
            (isHighPriority ? (
              <span
                className={cn(
                  "shrink-0 rounded px-1.5 py-px text-xs font-medium tabular-nums",
                  priorityTone,
                )}
              >
                P{annotation.priority}
              </span>
            ) : (
              <span className="shrink-0 text-xs font-medium tabular-nums text-subtle-foreground">
                P{annotation.priority}
              </span>
            ))}
          <span className="truncate text-sm font-medium text-foreground">
            {annotation.title}
          </span>
          <span className="text-xs text-subtle-foreground tabular-nums">
            {annotation.rangeLabel}
          </span>
        </div>
        {annotation.onDismiss && (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={t("common.close")}
            onClick={annotation.onDismiss}
            className="shrink-0 text-muted-foreground hover:text-foreground"
          >
            <X className="size-3.5" />
          </Button>
        )}
      </div>
      <div className="whitespace-pre-wrap text-base leading-relaxed text-foreground">
        {annotation.body}
      </div>
    </div>
  );
}

// Renders a review annotation metadata card beneath its anchored line in `@pierre/diffs`.
function renderCodeViewReviewAnnotation(
  ...args: CodeViewAnnotationArgs<CodeViewReviewAnnotation | undefined>
) {
  const meta = args[0].metadata;
  return meta ? <ReviewAnnotationCard annotation={meta} /> : null;
}

// Unified virtualized code and diff viewer backed by `@pierre/diffs` and the shared `highlights` worker pool.
export function CodeView(props: CodeViewProps) {
  const themeMode = useResolvedThemeMode();
  const workerPool = useWorkerPool();
  const workerReady = useDiffWorkerPoolReady(workerPool);

  const wrapLines = props.wrapLines ?? false;
  const showFileHeader = props.showFileHeader ?? props.type === "diff";
  const highLineThreshold =
    props.highLineThreshold ?? HIGH_LINE_COUNT_THRESHOLD;
  const diffStyle =
    props.type === "diff" ? (props.diffStyle ?? "unified") : "unified";

  const isFile = props.type === "file";
  const filePath = isFile ? props.path : "";
  const fileContent = isFile ? props.content : "";
  const fileLang = isFile ? props.lang : undefined;
  const fileLineCount = isFile ? props.lineCount : undefined;
  const selectedLineRange = isFile ? (props.selectedLineRange ?? null) : null;
  const reviewAnnotation = isFile ? (props.reviewAnnotation ?? null) : null;
  const fileDiffs = isFile ? undefined : props.fileDiffs;
  const fileDiff = isFile ? undefined : props.fileDiff;
  const diffPatch = isFile ? undefined : props.patch;
  const diffCacheScope = isFile ? undefined : props.cacheScope;

  const resolved = useMemo<{
    items: CodeViewItem<CodeViewReviewAnnotation | undefined>[];
    fallbackText: string;
    totalLines: number;
    useRawFallback: boolean;
  }>(() => {
    if (isFile) {
      const totalLines = fileLineCount ?? countTextLines(fileContent);
      const lineAnnotations = reviewAnnotation
        ? [
            {
              lineNumber: reviewAnnotation.lineNumber,
              metadata: {
                id: reviewAnnotation.id,
                rangeLabel: reviewAnnotation.rangeLabel,
                title: reviewAnnotation.title,
                body: reviewAnnotation.body,
                priority: reviewAnnotation.priority,
                onDismiss: reviewAnnotation.onDismiss,
              },
            },
          ]
        : undefined;
      return {
        items: [
          buildFileCodeViewItem<CodeViewReviewAnnotation | undefined>({
            path: filePath,
            content: fileContent,
            lang: fileLang,
            lineAnnotations,
          }),
        ],
        fallbackText: fileContent,
        totalLines,
        useRawFallback: false,
      };
    }

    if (fileDiffs && fileDiffs.length > 0) {
      const totalLines = fileDiffs.reduce(
        (sum, entry) => sum + countDiffLines(entry),
        0,
      );
      return {
        items: fileDiffs.map(
          (entry, idx) =>
            buildDiffCodeViewItem(entry, idx) as CodeViewItem<
              CodeViewReviewAnnotation | undefined
            >,
        ),
        fallbackText: diffPatch ?? "",
        totalLines,
        useRawFallback: false,
      };
    }

    if (fileDiff) {
      return {
        items: [
          buildDiffCodeViewItem(fileDiff, 0) as CodeViewItem<
            CodeViewReviewAnnotation | undefined
          >,
        ],
        fallbackText: diffPatch ?? "",
        totalLines: countDiffLines(fileDiff),
        useRawFallback: false,
      };
    }

    const patchText = diffPatch ?? "";
    const parsed = parsePatchForCodeView(
      patchText,
      diffCacheScope ?? "pamu-diff",
    );
    if (parsed.kind === "raw") {
      return {
        items: [],
        fallbackText: parsed.text,
        totalLines: countTextLines(parsed.text),
        useRawFallback: true,
      };
    }
    const totalLines = parsed.files.reduce(
      (sum, entry) => sum + countDiffLines(entry),
      0,
    );
    return {
      items: parsed.files.map(
        (entry, idx) =>
          buildDiffCodeViewItem(entry, idx) as CodeViewItem<
            CodeViewReviewAnnotation | undefined
          >,
      ),
      fallbackText: patchText,
      totalLines,
      useRawFallback: false,
    };
  }, [
    diffCacheScope,
    diffPatch,
    fileContent,
    fileDiff,
    fileDiffs,
    fileLang,
    fileLineCount,
    filePath,
    isFile,
    reviewAnnotation,
  ]);

  const tokenizeMaxLength = resolveCodeViewTokenizeMaxLength(
    resolved.totalLines,
    highLineThreshold,
  );
  const themeName = resolveCodeViewThemeName(themeMode);

  const options = useMemo(
    () => ({
      theme: themeName,
      themeType: themeMode,
      preferredHighlighter: PREFERRED_CODE_HIGHLIGHTER,
      overflow: wrapLines ? ("wrap" as const) : ("scroll" as const),
      diffStyle,
      diffIndicators: "bars" as const,
      disableFileHeader: !showFileHeader,
      hunkSeparators: "line-info" as const,
      tokenizeMaxLineLength: CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
      ...(tokenizeMaxLength !== undefined ? { tokenizeMaxLength } : {}),
      unsafeCSS: CODE_VIEW_UNSAFE_CSS,
      itemMetrics: {
        diffHeaderHeight: showFileHeader ? 32 : 0,
        hunkSeparatorHeight: 24,
        spacing: 0,
        paddingTop: 0,
        paddingBottom: 8,
      },
      layout: {
        paddingTop: 0,
        paddingBottom: 0,
        gap: 0,
      },
    }),
    [
      diffStyle,
      showFileHeader,
      themeMode,
      themeName,
      tokenizeMaxLength,
      wrapLines,
    ],
  );

  const selectedLines = useMemo(
    () =>
      isFile && selectedLineRange && resolved.items[0]
        ? {
            id: resolved.items[0].id,
            range: {
              start: selectedLineRange.start,
              end: selectedLineRange.end,
            },
          }
        : null,
    [isFile, resolved.items, selectedLineRange],
  );

  const renderAnnotation = reviewAnnotation
    ? renderCodeViewReviewAnnotation
    : undefined;

  if (resolved.useRawFallback || !workerReady) {
    return (
      <RawCodeFallback
        text={resolved.fallbackText}
        wrapLines={wrapLines}
        reviewAnnotation={reviewAnnotation}
        className={props.className}
      />
    );
  }

  return (
    <ErrorBoundary
      resetKeys={[resolved.fallbackText]}
      fallbackRender={() => (
        <RawCodeFallback
          text={resolved.fallbackText}
          wrapLines={wrapLines}
          reviewAnnotation={reviewAnnotation}
          className={props.className}
        />
      )}
    >
      <PierreCodeView<CodeViewReviewAnnotation | undefined, undefined>
        ref={props.viewerRef}
        items={resolved.items}
        options={options}
        selectedLines={selectedLines}
        renderAnnotation={renderAnnotation}
        className={cn(
          "pamu-code-view-surface min-h-0 flex-1 overflow-auto bg-background outline-none",
          props.className,
        )}
      />
    </ErrorBoundary>
  );
}
