/**
 * Lazy-loaded Mermaid diagram block for Markdown `mermaid` code fences (ADR 0004).
 * Defers importing `@streamdown/mermaid` until a closed `mermaid` fence renders in the browser,
 * offers Diagram / Source toggle and copy actions, and falls back cleanly to raw source on errors.
 */
import { Code2, Workflow } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";
import { trimTrailingSingleNewline } from "./markdownSafety";
import type { CodeThemeMode } from "./shikiHighlighter";

interface MarkdownMermaidBlockProps {
  code: string;
  isIncomplete?: boolean;
  themeMode: CodeThemeMode;
}

type MermaidPluginModule = typeof import("@streamdown/mermaid");

let mermaidModulePromise: Promise<MermaidPluginModule> | null = null;
let mermaidRenderQueue: Promise<void> = Promise.resolve();
let nextMermaidRenderSeq = 1;

// Lazily loads `@streamdown/mermaid` once on first closed diagram block.
function loadMermaidModule(): Promise<MermaidPluginModule> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("@streamdown/mermaid").catch((error) => {
      mermaidModulePromise = null;
      throw error;
    });
  }
  return mermaidModulePromise;
}

// Serializes Mermaid global theme initialization and SVG rendering with a unique per-render DOM ID.
function renderMermaidSerialized(
  code: string,
  themeMode: CodeThemeMode,
): Promise<string> {
  const task = mermaidRenderQueue.then(async () => {
    const mod = await loadMermaidModule();
    const renderId = `pamu-mermaid-${nextMermaidRenderSeq++}`;
    const instance = mod.mermaid.getMermaid({
      startOnLoad: false,
      securityLevel: "strict",
      theme: themeMode === "dark" ? "dark" : "default",
    });
    const output = await instance.render(renderId, code);
    return output.svg;
  });
  mermaidRenderQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

// Renders a fenced Mermaid diagram with lazy plugin loading, Diagram/Source toggle, and safe fallback.
export function MarkdownMermaidBlock({
  code,
  isIncomplete = false,
  themeMode,
}: MarkdownMermaidBlockProps) {
  const { t } = useTranslation();
  const normalizedCode = trimTrailingSingleNewline(code);
  const [copied, copyCode] = useCopyFeedback();
  const [showSource, setShowSource] = useState(false);
  const [svg, setSvg] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    if (isIncomplete || showSource || typeof window === "undefined") {
      return;
    }
    let cancelled = false;
    void renderMermaidSerialized(normalizedCode, themeMode)
      .then((renderedSvg) => {
        if (cancelled) return;
        setSvg(renderedSvg);
        setRenderError(null);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSvg(null);
        setRenderError(
          error instanceof Error ? error.message : String(error ?? ""),
        );
      });
    return () => {
      cancelled = true;
    };
  }, [isIncomplete, normalizedCode, showSource, themeMode]);

  const showingDiagram = !showSource && !isIncomplete && svg !== null;

  return (
    <div
      data-testid="markdown-mermaid-block"
      className="my-3 overflow-hidden rounded-xl border border-border-subtle bg-panel"
    >
      <div className="flex h-8 items-center justify-between gap-2 border-b border-border-subtle px-3">
        <span className="font-mono text-xs text-subtle-foreground">
          mermaid
        </span>
        <div className="flex items-center gap-1">
          {!isIncomplete && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={
                showSource ? t("markdown.viewDiagram") : t("markdown.viewCode")
              }
              title={
                showSource ? t("markdown.viewDiagram") : t("markdown.viewCode")
              }
              onClick={() => setShowSource((prev) => !prev)}
              className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
            >
              {showSource ? (
                <Workflow className="size-3.5" />
              ) : (
                <Code2 className="size-3.5" />
              )}
            </Button>
          )}
          <MarkdownCopyIconButton
            copied={copied}
            label={t("markdown.copyCode")}
            onClick={() => {
              void copyCode(normalizedCode);
            }}
          />
        </div>
      </div>

      {showingDiagram ? (
        <div
          data-testid="markdown-mermaid-svg"
          className="overflow-x-auto bg-background p-4 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
          // Mermaid renders sanitized SVG under `securityLevel: "strict"`.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid strict-mode SVG output is explicitly sandboxed by Mermaid's built-in DOMPurify sanitizer.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="bg-background">
          {renderError && !showSource && (
            <div className="border-b border-border-subtle bg-warning-surface px-3 py-1.5 text-xs text-warning-surface-foreground">
              {renderError}
            </div>
          )}
          <pre className="pamu-code-body m-0 overflow-x-auto px-3.5 py-3 font-mono whitespace-pre text-foreground">
            <code>{normalizedCode}</code>
          </pre>
        </div>
      )}
    </div>
  );
}
