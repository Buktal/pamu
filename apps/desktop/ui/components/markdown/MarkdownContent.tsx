/**
 * Controlled assistant Markdown renderer built on Streamdown, CJK boundary plugins, remark-breaks,
 * KaTeX math with dollar guards, styled tables and Shiki 4 code blocks, and raw-HTML neutralization.
 */
import { cjk } from "@streamdown/cjk";
import { cn } from "cn";
import type { ComponentProps, ReactNode } from "react";
import {
  createContext,
  memo,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ErrorBoundary } from "react-error-boundary";
import remarkBreaks from "remark-breaks";
import {
  type Components,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  Streamdown,
  type StreamdownProps,
  type UrlTransform,
  useIsCodeFenceIncomplete,
} from "streamdown";
import { Separator } from "@/components/ui/separator";
import {
  codeFenceMetaRemarkPlugin,
  gfmAlertRemarkPlugin,
  isCandidateMarkdownFileTarget,
  normalizeMarkdownCjkBareUrls,
  resolveInlineCodeFileTarget,
  windowsFileLinkRemarkPlugin,
} from "@/lib/markdown-links";
import { useResolvedThemeMode } from "@/lib/theme";
import { MarkdownCodeBlock } from "./code/MarkdownCodeBlock";
import { MarkdownMermaidBlock } from "./code/MarkdownMermaidBlock";
import type { CodeThemeMode } from "./code/shikiHighlighter";
import {
  MarkdownAlertBlockquote,
  MarkdownLink,
  useInsideMarkdownLink,
  useMarkdownWorkspaceContext,
  WorkspaceInlineCodeLink,
} from "./links";
import { MarkdownExternalImageCard } from "./MarkdownExternalImageCard";
import {
  MarkdownTable,
  MarkdownTableBody,
  MarkdownTableDataCell,
  MarkdownTableHead,
  MarkdownTableHeaderCell,
  MarkdownTableRow,
} from "./MarkdownTable";
import {
  classifyExternalUrl,
  classifyMarkdownImageSource,
  enforceSafeHtmlRehypePlugin,
  escapeRawHtmlRemarkPlugin,
} from "./markdownSafety";
import {
  ensureKatexStylesheetLoaded,
  ensureMarkdownMathPluginLoaded,
  getLoadedMarkdownMathPlugin,
  type MarkdownMathPlugin,
  normalizeMarkdownMath,
} from "./math/markdownMath";
import { useStreamingRevealRehypePlugins } from "./useStreamingTextReveal";

export interface MarkdownContentProps {
  content: string;
  streaming?: boolean;
  className?: string;
}

type ExtraNodeProp = { node?: unknown };
type MarkdownCodeProps = ComponentProps<"code"> &
  ExtraNodeProp & {
    "data-block"?: unknown;
    "data-fence-meta"?: unknown;
  };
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

const STREAMDOWN_PLUGINS_BASE = {
  cjk: pamuCjkPlugin,
};

const REMARK_PLUGINS: PluginList = [
  ...Object.entries(defaultRemarkPlugins).map(([key, plugin]) =>
    key === "gfm" ? disableSingleTilde(plugin) : plugin,
  ),
  windowsFileLinkRemarkPlugin,
  gfmAlertRemarkPlugin,
  codeFenceMetaRemarkPlugin,
  remarkBreaks,
  escapeRawHtmlRemarkPlugin,
];

// Two-stage safe HTML pipeline: remark allows only exact `<details>`/`<summary>`/`<br>`/`<kbd>` tags
// while escaping all other raw HTML to literal text; rehype-raw parses those safe fragments and our guard strips attributes.
const REHYPE_PLUGINS: PluginList = [
  defaultRehypePlugins.raw,
  enforceSafeHtmlRehypePlugin,
];

const REMARK_REHYPE_OPTIONS = { allowDangerousHtml: true } as const;
const LINK_SAFETY_CONFIG = { enabled: false } as const;

// Sanitizes link and image URLs at the HAST boundary while preserving workspace-local targets and `#heading` anchors.
const sanitizeMarkdownUrl: UrlTransform = (url, key, node) => {
  if (node.tagName === "img" && key === "src") {
    const classified = classifyMarkdownImageSource(url);
    if (classified.kind === "blocked") return "";
    return classified.kind === "workspace-local"
      ? classified.rawPath
      : classified.url;
  }
  const external = classifyExternalUrl(url);
  if (external.kind === "allowed") return external.url;
  const trimmed = url.trim();
  if (trimmed.startsWith("#") && trimmed.length > 1 && !/\s/.test(trimmed)) {
    return trimmed;
  }
  return isCandidateMarkdownFileTarget(trimmed) ? trimmed : "";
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

// Bridges Streamdown's inline and fenced code elements to file chips, pills, Mermaid, or MarkdownCodeBlock.
function MarkdownCodeRenderer({
  children,
  className,
  node: _node,
  "data-fence-meta": fenceMetaAttr,
  ...rest
}: MarkdownCodeProps) {
  const fenceIncomplete = useIsCodeFenceIncomplete();
  const { streaming, themeMode } = useContext(MarkdownRenderContext);
  const workspaceCtx = useMarkdownWorkspaceContext();
  const insideLink = useInsideMarkdownLink();
  const isBlock = "data-block" in rest;

  if (!isBlock) {
    if (!insideLink && workspaceCtx) {
      const codeText = extractCodeText(children);
      const target = resolveInlineCodeFileTarget(
        codeText,
        workspaceCtx.executionPath,
        workspaceCtx.baseDir,
      );
      if (target) {
        return (
          <WorkspaceInlineCodeLink
            ctx={workspaceCtx}
            target={target}
            className={className}
          >
            {children}
          </WorkspaceInlineCodeLink>
        );
      }
    }
    return (
      <code
        className={cn(
          "mx-0.5 rounded-sm bg-markdown-inline-code/55 px-1.5 py-0.5 font-mono text-sm text-foreground [box-decoration-break:clone]",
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
  const fenceMeta =
    typeof fenceMetaAttr === "string" ? fenceMetaAttr : undefined;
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
      fenceMeta={fenceMeta}
      isIncomplete={streaming && fenceIncomplete}
      themeMode={themeMode}
    />
  );
}

// Static component map kept referentially stable so Streamdown block memoization survives streaming and theme toggles.
const MARKDOWN_COMPONENTS: Components = {
  h1: ({ className: c, node: _node, ...props }) => (
    <h1
      className={cn("mt-6 mb-2.5 text-xl font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h2: ({ className: c, node: _node, ...props }) => (
    <h2
      className={cn("mt-5 mb-2 text-lg font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h3: ({ className: c, node: _node, ...props }) => (
    <h3
      className={cn("mt-4 mb-1.5 text-base font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h4: ({ className: c, node: _node, ...props }) => (
    <h4
      className={cn("mt-4 mb-1.5 text-sm font-semibold text-foreground", c)}
      {...props}
    />
  ),
  h5: ({ className: c, node: _node, ...props }) => (
    <h5
      className={cn("mt-4 mb-1.5 text-sm font-medium text-muted-foreground", c)}
      {...props}
    />
  ),
  h6: ({ className: c, node: _node, ...props }) => (
    <h6
      className={cn("mt-4 mb-1.5 text-sm font-normal text-muted-foreground", c)}
      {...props}
    />
  ),
  p: ({ className: c, node: _node, ...props }) => (
    <p
      className={cn("my-3.5 text-base leading-[1.75] text-foreground", c)}
      {...props}
    />
  ),
  strong: ({ className: c, node: _node, ...props }) => (
    <strong className={cn("font-medium text-foreground", c)} {...props} />
  ),
  ul: ({ className: c, node: _node, ...props }) => (
    <ul
      className={cn(
        "my-3 list-outside list-disc space-y-1.5 pl-5 marker:text-subtle-foreground [&_ol]:my-1.5 [&_ul]:my-1.5",
        c,
      )}
      {...props}
    />
  ),
  ol: ({ className: c, node: _node, ...props }) => (
    <ol
      className={cn(
        "my-3 list-outside list-decimal space-y-1.5 pl-5 marker:text-subtle-foreground [&_ol]:my-1.5 [&_ul]:my-1.5",
        c,
      )}
      {...props}
    />
  ),
  li: ({ className: c, node: _node, ...props }) => (
    <li
      className={cn("pl-1 text-base leading-[1.75] [&>p]:my-0 [&>p]:inline", c)}
      {...props}
    />
  ),
  blockquote: MarkdownAlertBlockquote,
  details: ({ className: c, node: _node, ...props }) => (
    <details
      className={cn(
        "my-3 rounded-lg border border-border-subtle bg-surface px-3.5 py-2.5 text-base text-foreground [&[open]>summary]:mb-2",
        c,
      )}
      {...props}
    />
  ),
  summary: ({ className: c, node: _node, ...props }) => (
    <summary
      className={cn(
        "cursor-pointer select-none font-medium text-foreground marker:text-subtle-foreground",
        c,
      )}
      {...props}
    />
  ),
  kbd: ({ className: c, node: _node, ...props }) => (
    <kbd
      className={cn(
        "pamu-kbd mx-0.5 inline-flex items-center rounded-sm px-1.5 py-0.5 font-mono text-xs leading-none text-foreground",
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
    <MarkdownLink href={href} className={c}>
      {children}
    </MarkdownLink>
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
  const { markdown: normalizedMarkdown, hasMath } = useMemo(
    () => normalizeMarkdownMath(normalizeMarkdownCjkBareUrls(content)),
    [content],
  );

  const [mathPlugin, setMathPlugin] = useState<MarkdownMathPlugin | null>(() =>
    hasMath ? getLoadedMarkdownMathPlugin() : null,
  );

  useEffect(() => {
    if (!hasMath) return;
    let cancelled = false;
    void ensureKatexStylesheetLoaded().catch(() => {});
    const cached = getLoadedMarkdownMathPlugin();
    if (cached) {
      setMathPlugin(cached);
      return;
    }
    void ensureMarkdownMathPluginLoaded()
      .then((loaded) => {
        if (!cancelled) setMathPlugin(loaded);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [hasMath]);

  const activeMathPlugin = hasMath
    ? (mathPlugin ?? getLoadedMarkdownMathPlugin())
    : null;
  const streamdownPlugins = useMemo(
    () =>
      activeMathPlugin
        ? { cjk: pamuCjkPlugin, math: activeMathPlugin }
        : STREAMDOWN_PLUGINS_BASE,
    [activeMathPlugin],
  );
  const renderContext = useMemo<MarkdownRenderContextValue>(
    () => ({ streaming, themeMode }),
    [streaming, themeMode],
  );

  const rehypePlugins = useStreamingRevealRehypePlugins(
    containerRef,
    streaming,
    REHYPE_PLUGINS,
  );

  return (
    <ErrorBoundary
      resetKeys={[content]}
      fallbackRender={() => (
        <div
          className={cn(
            "text-base whitespace-pre-wrap wrap-break-word text-foreground",
            className,
          )}
        >
          {content}
        </div>
      )}
    >
      <MarkdownRenderContext value={renderContext}>
        <div
          ref={containerRef}
          data-markdown-content=""
          className={cn(
            "pamu-markdown min-w-0 max-w-full wrap-break-word text-base leading-[1.75] text-foreground [&>*:first-child]:mt-0 [&>*:last-child]:mb-0",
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
            plugins={streamdownPlugins}
            remarkPlugins={REMARK_PLUGINS}
            rehypePlugins={rehypePlugins}
            remarkRehypeOptions={REMARK_REHYPE_OPTIONS}
            urlTransform={sanitizeMarkdownUrl}
            components={MARKDOWN_COMPONENTS}
          >
            {normalizedMarkdown}
          </Streamdown>
        </div>
      </MarkdownRenderContext>
    </ErrorBoundary>
  );
});
