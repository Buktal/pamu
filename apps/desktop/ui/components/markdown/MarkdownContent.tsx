/**
 * Controlled assistant Markdown renderer built on Streamdown, CJK boundary plugins, remark-breaks,
 * KaTeX math with dollar guards, styled tables and Shiki 4 code blocks, and raw-HTML neutralization.
 */
import { cjk } from "@streamdown/cjk";
import { createMathPlugin } from "@streamdown/math";
import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";
import {
  Component,
  createContext,
  memo,
  useContext,
  useMemo,
  useRef,
} from "react";
import remarkBreaks from "remark-breaks";
import {
  type Components,
  defaultRemarkPlugins,
  Streamdown,
  type StreamdownProps,
  type UrlTransform,
  useIsCodeFenceIncomplete,
} from "streamdown";
import { Separator } from "@/components/ui/separator";
import { useResolvedThemeMode } from "@/lib/theme";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";
import { MarkdownExternalImageCard } from "./MarkdownExternalImageCard";
import { MarkdownExternalLink } from "./MarkdownExternalLink";
import { MarkdownMermaidBlock } from "./MarkdownMermaidBlock";
import {
  MarkdownTable,
  MarkdownTableBody,
  MarkdownTableDataCell,
  MarkdownTableHead,
  MarkdownTableHeaderCell,
  MarkdownTableRow,
} from "./MarkdownTable";
import { normalizeSingleDollarMath } from "./markdownMath";
import {
  classifyExternalUrl,
  classifyMarkdownImageSource,
  escapeRawHtmlRemarkPlugin,
} from "./markdownSafety";
import { useStreamingTextReveal } from "./reveal/useStreamingTextReveal";
import type { CodeThemeMode } from "./shikiHighlighter";

export interface MarkdownContentProps {
  content: string;
  streaming?: boolean;
  className?: string;
}

type ExtraNodeProp = { node?: unknown };
type MarkdownCodeProps = ComponentProps<"code"> &
  ExtraNodeProp & { "data-block"?: unknown };
type PluginList = NonNullable<StreamdownProps["remarkPlugins"]>;
type PluginEntry = PluginList[number];

const LANGUAGE_CLASS_PATTERN = /(?:^|\s)language-([^\s]+)/;

interface MarkdownRenderContextValue {
  streaming: boolean;
  themeMode: CodeThemeMode;
}

const MarkdownRenderContext = createContext<MarkdownRenderContextValue>({
  streaming: false,
  themeMode: "dark",
});

// Statically passes `{ singleTilde: false }` to a remark plugin entry without inspecting minified function names.
function disableSingleTilde(plugin: PluginEntry): PluginEntry {
  if (!Array.isArray(plugin)) {
    return typeof plugin === "function"
      ? [plugin, { singleTilde: false }]
      : plugin;
  }
  const [attacher, options] = plugin;
  return [
    attacher,
    {
      ...(typeof options === "object" && options !== null ? options : {}),
      singleTilde: false,
    },
  ];
}

// Configures Streamdown CJK post-GFM plugins statically with single-tilde strikethrough disabled (ADR 0004).
const pamuCjkRemarkPluginsAfter =
  cjk.remarkPluginsAfter.map(disableSingleTilde);

const pamuCjkPlugin = {
  ...cjk,
  remarkPlugins: [...cjk.remarkPluginsBefore, ...pamuCjkRemarkPluginsAfter],
  remarkPluginsAfter: pamuCjkRemarkPluginsAfter,
};

// Enables display ($$...$$) and guarded inline ($...$) KaTeX rendering using semantic error color.
const pamuMathPlugin = createMathPlugin({
  singleDollarTextMath: true,
  errorColor: "var(--muted-foreground)",
});

const STREAMDOWN_PLUGINS = {
  cjk: pamuCjkPlugin,
  math: pamuMathPlugin,
};

const REMARK_PLUGINS: PluginList = [
  ...Object.entries(defaultRemarkPlugins).map(([key, plugin]) =>
    key === "gfm" ? disableSingleTilde(plugin) : plugin,
  ),
  remarkBreaks,
  escapeRawHtmlRemarkPlugin,
];

// Explicitly omits rehype-raw and rehype-harden: raw HTML is neutralized in remark and URL safety is enforced via urlTransform + custom components.
const REHYPE_PLUGINS: PluginList = [];

const REMARK_REHYPE_OPTIONS = { allowDangerousHtml: false } as const;
const LINK_SAFETY_CONFIG = { enabled: false } as const;

// Sanitizes link and image URLs at the HAST boundary so disallowed protocols never reach React props.
const sanitizeMarkdownUrl: UrlTransform = (url, key, node) => {
  if (node.tagName === "img" && key === "src") {
    const classified = classifyMarkdownImageSource(url);
    return classified.kind === "blocked" ? "" : classified.url;
  }
  const classified = classifyExternalUrl(url);
  return classified.kind === "allowed" ? classified.url : "";
};

// Extracts plain string content from React children emitted by Streamdown code elements.
function extractCodeText(children: ReactNode): string {
  if (typeof children === "string") return children;
  if (typeof children === "number") return String(children);
  if (Array.isArray(children)) {
    return children.map(extractCodeText).join("");
  }
  return "";
}

// Parses the fenced language token from a Markdown code element's className.
function parseCodeLanguage(className?: string): string {
  if (!className) return "text";
  const match = LANGUAGE_CLASS_PATTERN.exec(className);
  return match?.[1] ?? "text";
}

interface MarkdownErrorBoundaryProps {
  fallbackText: string;
  className?: string;
  children: ReactNode;
}

interface MarkdownErrorBoundaryState {
  hasError: boolean;
}

/**
 * React error boundary isolating unexpected Markdown parser or renderer exceptions
 * by falling back cleanly to plain text until the source content changes.
 */
class MarkdownErrorBoundary extends Component<
  MarkdownErrorBoundaryProps,
  MarkdownErrorBoundaryState
> {
  state: MarkdownErrorBoundaryState = { hasError: false };

  // Marks the boundary tripped when any descendant Markdown renderer throws.
  static getDerivedStateFromError(): MarkdownErrorBoundaryState {
    return { hasError: true };
  }

  // Resets the fallback flag whenever incoming Markdown content changes.
  override componentDidUpdate(prevProps: MarkdownErrorBoundaryProps): void {
    if (
      this.state.hasError &&
      prevProps.fallbackText !== this.props.fallbackText
    ) {
      this.setState({ hasError: false });
    }
  }

  // Renders plain-text fallback on error or passes through children normally.
  override render() {
    if (this.state.hasError) {
      return (
        <div
          className={cn(
            "text-base whitespace-pre-wrap break-words text-foreground",
            this.props.className,
          )}
        >
          {this.props.fallbackText}
        </div>
      );
    }
    return this.props.children;
  }
}

// Bridges Streamdown's inline and fenced code elements to inline pills or MarkdownCodeBlock.
function MarkdownCodeRenderer({
  children,
  className,
  node: _node,
  ...rest
}: MarkdownCodeProps) {
  const fenceIncomplete = useIsCodeFenceIncomplete();
  const { streaming, themeMode } = useContext(MarkdownRenderContext);
  const isBlock = "data-block" in rest;

  if (!isBlock) {
    return (
      <code
        className={cn(
          "mx-0.5 rounded-sm bg-markdown-inline-code px-1.5 py-0.5 font-mono text-sm text-foreground",
          className,
        )}
        {...rest}
      >
        {children}
      </code>
    );
  }

  const language = parseCodeLanguage(className);
  const codeText = extractCodeText(children);
  if (language.toLowerCase() === "mermaid") {
    return (
      <MarkdownMermaidBlock
        code={codeText}
        isIncomplete={streaming && fenceIncomplete}
        themeMode={themeMode}
      />
    );
  }

  return (
    <MarkdownCodeBlock
      code={codeText}
      language={language}
      isIncomplete={streaming && fenceIncomplete}
      themeMode={themeMode}
    />
  );
}

// Static component map kept referentially stable so Streamdown block memoization survives streaming and theme toggles.
const MARKDOWN_COMPONENTS: Components = {
  h1: ({ className: c, node: _node, ...props }) => (
    <h1
      className={cn(
        "mt-6 mb-3 text-xl font-semibold tracking-tight text-foreground",
        c,
      )}
      {...props}
    />
  ),
  h2: ({ className: c, node: _node, ...props }) => (
    <h2
      className={cn(
        "mt-5 mb-2.5 text-lg font-semibold tracking-tight text-foreground",
        c,
      )}
      {...props}
    />
  ),
  h3: ({ className: c, node: _node, ...props }) => (
    <h3
      className={cn("mt-4 mb-2 text-base font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h4: ({ className: c, node: _node, ...props }) => (
    <h4
      className={cn("mt-3.5 mb-1.5 text-sm font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h5: ({ className: c, node: _node, ...props }) => (
    <h5
      className={cn("mt-3 mb-1.5 text-sm font-medium text-foreground", c)}
      {...props}
    />
  ),
  h6: ({ className: c, node: _node, ...props }) => (
    <h6
      className={cn("mt-3 mb-1 text-sm font-medium text-muted-foreground", c)}
      {...props}
    />
  ),
  p: ({ className: c, node: _node, ...props }) => (
    <p
      className={cn(
        "my-2.5 text-base leading-[1.75] tracking-[0.005em] text-foreground",
        c,
      )}
      {...props}
    />
  ),
  strong: ({ className: c, node: _node, ...props }) => (
    <strong className={cn("font-semibold text-foreground", c)} {...props} />
  ),
  ul: ({ className: c, node: _node, ...props }) => (
    <ul
      className={cn(
        "my-2.5 list-outside list-disc space-y-1.5 pl-5 marker:text-subtle-foreground [&_ol]:my-1.5 [&_ul]:my-1.5",
        c,
      )}
      {...props}
    />
  ),
  ol: ({ className: c, node: _node, ...props }) => (
    <ol
      className={cn(
        "my-2.5 list-inside list-decimal space-y-1.5 pl-0 marker:text-subtle-foreground [&_ol]:my-1.5 [&_ul]:my-1.5",
        c,
      )}
      {...props}
    />
  ),
  li: ({ className: c, node: _node, ...props }) => (
    <li
      className={cn(
        "pl-1 text-base leading-[1.75] tracking-[0.005em] [&>p]:my-0 [&>p]:inline",
        c,
      )}
      {...props}
    />
  ),
  blockquote: ({ className: c, node: _node, ...props }) => (
    <blockquote
      className={cn(
        "my-3 border-l-2 border-border pl-3.5 text-muted-foreground [&_p]:my-0 [&_p+p]:mt-2",
        c,
      )}
      {...props}
    />
  ),
  hr: ({ className: c }) => (
    <Separator className={cn("my-4 bg-border-subtle", c)} />
  ),
  code: MarkdownCodeRenderer,
  a: ({ href, children, className: c }) => (
    <MarkdownExternalLink href={href} className={c}>
      {children}
    </MarkdownExternalLink>
  ),
  img: ({ src, alt, className: c }) => (
    <MarkdownExternalImageCard src={src} alt={alt} className={c} />
  ),
  table: MarkdownTable,
  thead: MarkdownTableHead,
  tbody: MarkdownTableBody,
  tr: MarkdownTableRow,
  th: MarkdownTableHeaderCell,
  td: MarkdownTableDataCell,
};

// Renders controlled assistant Markdown with streaming code fences, KaTeX, GFM tables, and safe external links/images.
/** DOM attribute marking a MarkdownContent root for non-destructive CSS find-highlighting. */
export const MARKDOWN_CONTENT_ATTR = "data-markdown-content";

/** DOM attribute marking code-block header chrome excluded from in-thread find-highlighting. */
export const MARKDOWN_CODE_CHROME_ATTR = "data-markdown-code-chrome";

export const MarkdownContent = memo(function MarkdownContent({
  content,
  streaming = false,
  className,
}: MarkdownContentProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const themeMode = useResolvedThemeMode();
  const normalizedMarkdown = useMemo(
    () => normalizeSingleDollarMath(content),
    [content],
  );
  const renderContext = useMemo<MarkdownRenderContextValue>(
    () => ({ streaming, themeMode }),
    [streaming, themeMode],
  );

  useStreamingTextReveal(containerRef, streaming, normalizedMarkdown);

  return (
    <MarkdownErrorBoundary fallbackText={content} className={className}>
      <MarkdownRenderContext.Provider value={renderContext}>
        <div
          ref={containerRef}
          data-markdown-content=""
          className={cn(
            "pamu-markdown min-w-0 max-w-full break-words text-base leading-[1.75] tracking-[0.005em] text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
            className,
          )}
        >
          {/* Keep mode="streaming" stable across stream end so Streamdown never unmounts mounted code/table blocks or clears text selection. */}
          <Streamdown
            mode="streaming"
            parseIncompleteMarkdown={streaming}
            animated={false}
            isAnimating={streaming}
            controls={false}
            linkSafety={LINK_SAFETY_CONFIG}
            plugins={STREAMDOWN_PLUGINS}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={REHYPE_PLUGINS}
            remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
            urlTransform={sanitizeMarkdownUrl}
            components={MARKDOWN_COMPONENTS}
          >
            {normalizedMarkdown}
          </Streamdown>
        </div>
      </MarkdownRenderContext.Provider>
    </MarkdownErrorBoundary>
  );
});
