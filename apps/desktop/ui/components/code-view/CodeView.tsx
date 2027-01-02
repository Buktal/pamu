/**
 * Unified `@pierre/diffs` `<CodeView>` wrapper shared across read-only file previews (`type: "file"`)
 * and local/checkpoint Git diff inspection (`type: "diff"`). Enforces semantic Light/Dark theming,
 * automatic plain-text fallback above the high-line threshold (`tokenizeMaxLength: 0`), inline review
 * annotations, diff gutter comment triggers, line-range selection, and a plain-text error boundary.
 */
import type {
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  LineAnnotation,
  SelectedLineRange,
  SupportedLanguages,
} from "@pierre/diffs";
import {
  type CodeViewAnnotationArgs,
  type CodeViewHandle,
  type CodeViewReactOptions,
  CodeView as PierreCodeView,
  useWorkerPool,
} from "@pierre/diffs/react";
import { cn } from "cn";
import { X } from "lucide-react";
import { type ReactNode, type Ref, useCallback, useMemo } from "react";
import { ErrorBoundary } from "react-error-boundary";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { type ResolvedThemeMode, useResolvedThemeMode } from "@/lib/theme";
import {
  buildDiffCodeViewItem,
  buildFileCodeViewItem,
  CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
  type CodeViewDiffAnnotation,
  type CodeViewFileAnnotation,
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

export type { CodeViewDiffAnnotation, CodeViewFileAnnotation };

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
  fileAnnotations?: readonly LineAnnotation<CodeViewDiffAnnotation>[];
  renderFileAnnotation?: (
    annotation: LineAnnotation<CodeViewDiffAnnotation>,
  ) => ReactNode;
  enableLineComments?: boolean;
  onFileLineCommentTrigger?: (range: SelectedLineRange) => void;
  className?: string;
  viewerRef?: Ref<
    CodeViewHandle<CodeViewFileAnnotation | undefined, undefined>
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
  diffAnnotations?: readonly DiffLineAnnotation<CodeViewDiffAnnotation>[];
  renderDiffAnnotation?: (
    annotation: DiffLineAnnotation<CodeViewDiffAnnotation>,
    fileDiff: FileDiffMetadata,
  ) => ReactNode;
  selectedLineRange?: SelectedLineRange | null;
  enableLineComments?: boolean;
  onDiffLineCommentTrigger?: (
    range: SelectedLineRange,
    fileDiff: FileDiffMetadata,
  ) => void;
  onSelectedLinesChange?: (range: SelectedLineRange | null) => void;
  className?: string;
  viewerRef?: Ref<
    CodeViewHandle<CodeViewDiffAnnotation | undefined, undefined>
  >;
}

export type CodeViewProps = CodeViewFileProps | CodeViewDiffProps;

// Builds shared `@pierre/diffs` options for both file and diff viewers.
function buildBaseCodeViewOptions(params: {
  themeMode: ResolvedThemeMode;
  diffStyle: "unified" | "split";
  wrapLines: boolean;
  showFileHeader: boolean;
  tokenizeMaxLength: number | undefined;
}) {
  return {
    theme: resolveCodeViewThemeName(params.themeMode),
    themeType: params.themeMode,
    preferredHighlighter: PREFERRED_CODE_HIGHLIGHTER,
    overflow: params.wrapLines ? ("wrap" as const) : ("scroll" as const),
    diffStyle: params.diffStyle,
    diffIndicators: "bars" as const,
    disableFileHeader: !params.showFileHeader,
    hunkSeparators: "line-info" as const,
    tokenizeMaxLineLength: CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
    ...(params.tokenizeMaxLength !== undefined
      ? { tokenizeMaxLength: params.tokenizeMaxLength }
      : {}),
    unsafeCSS: CODE_VIEW_UNSAFE_CSS,
    itemMetrics: {
      diffHeaderHeight: params.showFileHeader ? 32 : 0,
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
  };
}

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
          wrapLines ? "whitespace-pre-wrap wrap-break-word" : "whitespace-pre",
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

// Renders the file-preview specialization of `<PierreCodeView>` with optional review and inline comments.
function FileCodeViewInner(
  props: CodeViewFileProps & { workerReady: boolean },
) {
  const themeMode = useResolvedThemeMode();
  const wrapLines = props.wrapLines ?? false;
  const showFileHeader = props.showFileHeader ?? false;
  const highLineThreshold =
    props.highLineThreshold ?? HIGH_LINE_COUNT_THRESHOLD;
  const reviewAnnotation = props.reviewAnnotation ?? null;
  const enableLineComments = props.enableLineComments ?? false;
  const { onFileLineCommentTrigger, renderFileAnnotation } = props;

  const resolved = useMemo(() => {
    const totalLines = props.lineCount ?? countTextLines(props.content);
    const lineAnnotations: LineAnnotation<
      CodeViewFileAnnotation | undefined
    >[] = [];
    if (reviewAnnotation) {
      lineAnnotations.push({
        lineNumber: reviewAnnotation.lineNumber,
        metadata: {
          kind: "review",
          review: {
            id: reviewAnnotation.id,
            rangeLabel: reviewAnnotation.rangeLabel,
            title: reviewAnnotation.title,
            body: reviewAnnotation.body,
            priority: reviewAnnotation.priority,
            onDismiss: reviewAnnotation.onDismiss,
          },
        },
      });
    }
    if (props.fileAnnotations && props.fileAnnotations.length > 0) {
      for (const entry of props.fileAnnotations) {
        lineAnnotations.push(entry);
      }
    }
    const item = buildFileCodeViewItem<CodeViewFileAnnotation | undefined>({
      path: props.path,
      content: props.content,
      lang: props.lang,
      lineAnnotations: lineAnnotations.length > 0 ? lineAnnotations : undefined,
    });
    return { items: [item], totalLines };
  }, [
    props.content,
    props.fileAnnotations,
    props.lang,
    props.lineCount,
    props.path,
    reviewAnnotation,
  ]);

  const tokenizeMaxLength = resolveCodeViewTokenizeMaxLength(
    resolved.totalLines,
    highLineThreshold,
  );
  const options = useMemo<
    CodeViewReactOptions<CodeViewFileAnnotation | undefined, undefined>
  >(
    () => ({
      ...buildBaseCodeViewOptions({
        themeMode,
        diffStyle: "unified",
        wrapLines,
        showFileHeader,
        tokenizeMaxLength,
      }),
      ...(enableLineComments
        ? {
            enableGutterUtility: true,
            enableLineSelection: true,
            lineHoverHighlight: "both" as const,
            onGutterUtilityClick: (range, context) => {
              if (context.type === "file" && onFileLineCommentTrigger) {
                onFileLineCommentTrigger(range);
              }
            },
            onLineSelectionEnd: (range, context) => {
              if (
                range &&
                context.type === "file" &&
                onFileLineCommentTrigger
              ) {
                onFileLineCommentTrigger(range);
              }
            },
          }
        : {}),
    }),
    [
      enableLineComments,
      onFileLineCommentTrigger,
      showFileHeader,
      themeMode,
      tokenizeMaxLength,
      wrapLines,
    ],
  );
  const selectedLines = useMemo(
    () =>
      props.selectedLineRange && resolved.items[0]
        ? {
            id: resolved.items[0].id,
            range: {
              start: props.selectedLineRange.start,
              end: props.selectedLineRange.end,
            },
          }
        : null,
    [props.selectedLineRange, resolved.items],
  );

  const renderAnnotation = useCallback(
    (...args: CodeViewAnnotationArgs<CodeViewFileAnnotation | undefined>) => {
      const [annotation, , item] = args;
      if (item.type !== "file" || !annotation.metadata) return null;
      if (annotation.metadata.kind === "review") {
        return <ReviewAnnotationCard annotation={annotation.metadata.review} />;
      }
      if (!renderFileAnnotation) return null;
      return renderFileAnnotation(
        annotation as LineAnnotation<CodeViewDiffAnnotation>,
      );
    },
    [renderFileAnnotation],
  );

  const hasAnnotations = Boolean(
    reviewAnnotation || (renderFileAnnotation && props.fileAnnotations?.length),
  );

  if (!props.workerReady) {
    return (
      <RawCodeFallback
        text={props.content}
        wrapLines={wrapLines}
        reviewAnnotation={reviewAnnotation}
        className={props.className}
      />
    );
  }

  return (
    <ErrorBoundary
      resetKeys={[props.content]}
      fallbackRender={() => (
        <RawCodeFallback
          text={props.content}
          wrapLines={wrapLines}
          reviewAnnotation={reviewAnnotation}
          className={props.className}
        />
      )}
    >
      <PierreCodeView<CodeViewFileAnnotation | undefined, undefined>
        ref={props.viewerRef}
        items={resolved.items}
        options={options}
        selectedLines={selectedLines}
        renderAnnotation={hasAnnotations ? renderAnnotation : undefined}
        className={cn(
          "pamu-code-view-surface min-h-0 flex-1 overflow-auto bg-background outline-none",
          props.className,
        )}
      />
    </ErrorBoundary>
  );
}

// Renders the diff-viewer specialization of `<PierreCodeView>` with optional inline line comments.
function DiffCodeViewInner(
  props: CodeViewDiffProps & { workerReady: boolean },
) {
  const themeMode = useResolvedThemeMode();
  const wrapLines = props.wrapLines ?? false;
  const showFileHeader = props.showFileHeader ?? true;
  const highLineThreshold =
    props.highLineThreshold ?? HIGH_LINE_COUNT_THRESHOLD;
  const diffStyle = props.diffStyle ?? "unified";
  const enableLineComments = props.enableLineComments ?? false;

  const resolved = useMemo<{
    items: CodeViewItem<CodeViewDiffAnnotation | undefined>[];
    fallbackText: string;
    totalLines: number;
    useRawFallback: boolean;
  }>(() => {
    const firstFileAnnotations = props.diffAnnotations;
    if (props.fileDiffs && props.fileDiffs.length > 0) {
      const totalLines = props.fileDiffs.reduce(
        (sum, entry) => sum + countDiffLines(entry),
        0,
      );
      return {
        items: props.fileDiffs.map((entry, idx) =>
          buildDiffCodeViewItem<CodeViewDiffAnnotation | undefined>(
            entry,
            idx,
            idx === 0 ? firstFileAnnotations : undefined,
          ),
        ),
        fallbackText: props.patch ?? "",
        totalLines,
        useRawFallback: false,
      };
    }
    if (props.fileDiff) {
      return {
        items: [
          buildDiffCodeViewItem<CodeViewDiffAnnotation | undefined>(
            props.fileDiff,
            0,
            firstFileAnnotations,
          ),
        ],
        fallbackText: props.patch ?? "",
        totalLines: countDiffLines(props.fileDiff),
        useRawFallback: false,
      };
    }
    const patchText = props.patch ?? "";
    const parsed = parsePatchForCodeView(
      patchText,
      props.cacheScope ?? "pamu-diff",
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
      items: parsed.files.map((entry, idx) =>
        buildDiffCodeViewItem<CodeViewDiffAnnotation | undefined>(
          entry,
          idx,
          idx === 0 ? firstFileAnnotations : undefined,
        ),
      ),
      fallbackText: patchText,
      totalLines,
      useRawFallback: false,
    };
  }, [
    props.cacheScope,
    props.diffAnnotations,
    props.fileDiff,
    props.fileDiffs,
    props.patch,
  ]);

  const tokenizeMaxLength = resolveCodeViewTokenizeMaxLength(
    resolved.totalLines,
    highLineThreshold,
  );
  const { onDiffLineCommentTrigger, renderDiffAnnotation } = props;

  const options = useMemo<
    CodeViewReactOptions<CodeViewDiffAnnotation | undefined, undefined>
  >(
    () => ({
      ...buildBaseCodeViewOptions({
        themeMode,
        diffStyle,
        wrapLines,
        showFileHeader,
        tokenizeMaxLength,
      }),
      ...(enableLineComments
        ? {
            enableGutterUtility: true,
            enableLineSelection: true,
            lineHoverHighlight: "both" as const,
            onGutterUtilityClick: (range, context) => {
              if (context.type === "diff" && onDiffLineCommentTrigger) {
                onDiffLineCommentTrigger(range, context.item.fileDiff);
              }
            },
            onLineSelectionEnd: (range, context) => {
              if (
                range &&
                context.type === "diff" &&
                onDiffLineCommentTrigger
              ) {
                onDiffLineCommentTrigger(range, context.item.fileDiff);
              }
            },
          }
        : {}),
    }),
    [
      diffStyle,
      enableLineComments,
      onDiffLineCommentTrigger,
      showFileHeader,
      themeMode,
      tokenizeMaxLength,
      wrapLines,
    ],
  );

  const selectedLines = useMemo(
    () =>
      props.selectedLineRange && resolved.items[0]
        ? {
            id: resolved.items[0].id,
            range: props.selectedLineRange,
          }
        : null,
    [props.selectedLineRange, resolved.items],
  );

  const renderAnnotation = useCallback(
    (...args: CodeViewAnnotationArgs<CodeViewDiffAnnotation | undefined>) => {
      if (!renderDiffAnnotation) return null;
      const [annotation, target, item] = args;
      if (item.type !== "diff" || !annotation.metadata) return null;
      return renderDiffAnnotation(
        annotation as DiffLineAnnotation<CodeViewDiffAnnotation>,
        target as FileDiffMetadata,
      );
    },
    [renderDiffAnnotation],
  );

  if (resolved.useRawFallback || !props.workerReady) {
    return (
      <RawCodeFallback
        text={resolved.fallbackText}
        wrapLines={wrapLines}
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
          className={props.className}
        />
      )}
    >
      <PierreCodeView<CodeViewDiffAnnotation | undefined, undefined>
        ref={props.viewerRef}
        items={resolved.items}
        options={options}
        selectedLines={selectedLines}
        onSelectedLinesChange={
          props.onSelectedLinesChange
            ? (selection) =>
                props.onSelectedLinesChange?.(selection?.range ?? null)
            : undefined
        }
        renderAnnotation={renderDiffAnnotation ? renderAnnotation : undefined}
        className={cn(
          "pamu-code-view-surface min-h-0 flex-1 overflow-auto bg-background outline-none",
          props.className,
        )}
      />
    </ErrorBoundary>
  );
}

// Unified virtualized code and diff viewer backed by `@pierre/diffs` and the shared `highlights` worker pool.
export function CodeView(props: CodeViewProps) {
  const workerPool = useWorkerPool();
  const workerReady = useDiffWorkerPoolReady(workerPool);

  if (props.type === "file") {
    return <FileCodeViewInner {...props} workerReady={workerReady} />;
  }
  return <DiffCodeViewInner {...props} workerReady={workerReady} />;
}
