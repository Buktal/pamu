/**
 * Unified `@pierre/diffs` `<CodeView>` wrapper shared across read-only file previews (`type: "file"`)
 * and local Git diff inspection (`type: "diff"`). Enforces semantic Light/Dark theming, automatic
 * plain-text fallback above the high-line threshold (`tokenizeMaxLength: 0`), and an error boundary
 * falling back cleanly to plain monospace text if parsing or rendering fails.
 */
import type {
  CodeViewItem,
  FileDiffMetadata,
  SupportedLanguages,
} from "@pierre/diffs";
import {
  type CodeViewHandle,
  CodeView as PierreCodeView,
  useWorkerPool,
} from "@pierre/diffs/react";
import { cn } from "cn";
import { Component, type ReactNode, type Ref, useMemo } from "react";
import { useResolvedThemeMode } from "@/lib/theme";
import {
  buildDiffCodeViewItem,
  buildFileCodeViewItem,
  CODE_VIEW_TOKENIZE_MAX_LINE_LENGTH,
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

export interface CodeViewFileProps {
  type: "file";
  path: string;
  content: string;
  lineCount?: number;
  lang?: SupportedLanguages;
  wrapLines?: boolean;
  showFileHeader?: boolean;
  highLineThreshold?: number;
  className?: string;
  viewerRef?: Ref<CodeViewHandle<undefined, undefined>>;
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
  viewerRef?: Ref<CodeViewHandle<undefined, undefined>>;
}

export type CodeViewProps = CodeViewFileProps | CodeViewDiffProps;

interface CodeViewErrorBoundaryProps {
  fallbackText: string;
  wrapLines: boolean;
  className?: string;
  children: ReactNode;
}

interface CodeViewErrorBoundaryState {
  hasError: boolean;
}

/**
 * Isolates unexpected `@pierre/diffs` rendering exceptions by falling back to raw monospace text.
 */
class CodeViewErrorBoundary extends Component<
  CodeViewErrorBoundaryProps,
  CodeViewErrorBoundaryState
> {
  state: CodeViewErrorBoundaryState = { hasError: false };

  // Captures descendant viewer exceptions so the side pane remains usable.
  static getDerivedStateFromError(): CodeViewErrorBoundaryState {
    return { hasError: true };
  }

  // Resets the error state whenever the displayed text changes.
  override componentDidUpdate(prevProps: CodeViewErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      prevProps.fallbackText !== this.props.fallbackText
    ) {
      this.setState({ hasError: false });
    }
  }

  // Renders raw plain monospace fallback text when tripped, otherwise renders children normally.
  override render() {
    if (this.state.hasError) {
      return (
        <RawCodeFallback
          text={this.props.fallbackText}
          wrapLines={this.props.wrapLines}
          className={this.props.className}
        />
      );
    }
    return this.props.children;
  }
}

// Renders raw plain monospace text cleanly when a patch cannot be parsed or the viewer throws.
function RawCodeFallback({
  text,
  wrapLines,
  className,
}: {
  text: string;
  wrapLines: boolean;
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
  const fileDiffs = isFile ? undefined : props.fileDiffs;
  const fileDiff = isFile ? undefined : props.fileDiff;
  const diffPatch = isFile ? undefined : props.patch;
  const diffCacheScope = isFile ? undefined : props.cacheScope;

  const resolved = useMemo<{
    items: CodeViewItem<undefined>[];
    fallbackText: string;
    totalLines: number;
    useRawFallback: boolean;
  }>(() => {
    if (isFile) {
      const totalLines = fileLineCount ?? countTextLines(fileContent);
      return {
        items: [
          buildFileCodeViewItem({
            path: filePath,
            content: fileContent,
            lang: fileLang,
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
        items: fileDiffs.map((entry, idx) => buildDiffCodeViewItem(entry, idx)),
        fallbackText: diffPatch ?? "",
        totalLines,
        useRawFallback: false,
      };
    }

    if (fileDiff) {
      return {
        items: [buildDiffCodeViewItem(fileDiff, 0)],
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
      items: parsed.files.map((entry, idx) =>
        buildDiffCodeViewItem(entry, idx),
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

  if (resolved.useRawFallback || !workerReady) {
    return (
      <RawCodeFallback
        text={resolved.fallbackText}
        wrapLines={wrapLines}
        className={props.className}
      />
    );
  }

  return (
    <CodeViewErrorBoundary
      fallbackText={resolved.fallbackText}
      wrapLines={wrapLines}
      className={props.className}
    >
      <PierreCodeView
        ref={props.viewerRef}
        items={resolved.items}
        options={options}
        className={cn(
          "pamu-code-view-surface min-h-0 flex-1 overflow-auto bg-background outline-none",
          props.className,
        )}
      />
    </CodeViewErrorBoundary>
  );
}
