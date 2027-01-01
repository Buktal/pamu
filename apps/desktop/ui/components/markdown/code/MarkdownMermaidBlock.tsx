/**
 * Lazy-loaded Mermaid diagram block for Markdown `mermaid` code fences (ADR 0004).
 * Defers importing `@streamdown/mermaid` until a closed `mermaid` fence renders in the browser,
 * offers Diagram / Source toggle and copy actions, and falls back cleanly to raw source on errors.
 */
import { Mutex } from "es-toolkit";
import { AlertTriangle, Code2, Maximize2, Workflow } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { MarkdownCopyIconButton } from "@/components/markdown/MarkdownCopyIconButton";
import { trimTrailingSingleNewline } from "@/components/markdown/markdownSafety";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { ScrollableRegion } from "@/components/scrollable-region";
import { useCopyFeedback } from "@/lib/clipboard";
import { MermaidZoomDialog } from "./MermaidZoomDialog";
import type { CodeThemeMode } from "./shikiHighlighter";

interface MarkdownMermaidBlockProps {
  code: string;
  isIncomplete?: boolean;
  themeMode: CodeThemeMode;
}

type MermaidPluginModule = typeof import("@streamdown/mermaid");

let mermaidModulePromise: Promise<MermaidPluginModule> | null = null;
const mermaidRenderMutex = new Mutex();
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

// Serializes Mermaid global theme initialization and SVG rendering via `es-toolkit` `Mutex`.
async function renderMermaidSerialized(
  code: string,
  themeMode: CodeThemeMode,
): Promise<string> {
  await mermaidRenderMutex.acquire();
  try {
    const mod = await loadMermaidModule();
    const renderId = `pamu-mermaid-${nextMermaidRenderSeq++}`;
    const instance = mod.mermaid.getMermaid({
      startOnLoad: false,
      securityLevel: "strict",
      theme: themeMode === "dark" ? "dark" : "default",
    });
    const output = await instance.render(renderId, code);
    return output.svg;
  } finally {
    mermaidRenderMutex.release();
  }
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
  const [fullscreenOpen, setFullscreenOpen] = useState(false);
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
  const toggleLabel = showSource
    ? t("markdown.viewDiagram")
    : t("markdown.viewCode");

  return (
    <div
      data-testid="markdown-mermaid-block"
      className="my-4 overflow-hidden rounded-xl border border-border bg-card text-foreground"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle px-3 py-2 text-base text-muted-foreground">
        <span className="inline-flex min-w-0 items-center gap-1.5 select-none">
          <WorkspaceFileIcon
            name="diagram.mmd"
            kind="file"
            className="size-4 shrink-0"
          />
          <span className="truncate font-mono text-sm lowercase">mermaid</span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
          {showingDiagram && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("markdown.expandDiagram")}
                    onClick={() => setFullscreenOpen(true)}
                    className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                <Maximize2 className="size-3.5" />
              </TooltipTrigger>
              <AppTooltipContent side="top">
                <span className="text-sm">{t("markdown.expandDiagram")}</span>
              </AppTooltipContent>
            </Tooltip>
          )}
          {!isIncomplete && (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={toggleLabel}
                    onClick={() => setShowSource((prev) => !prev)}
                    className="text-muted-foreground hover:bg-surface-hover hover:text-foreground"
                  />
                }
              >
                {showSource ? (
                  <Workflow className="size-3.5" />
                ) : (
                  <Code2 className="size-3.5" />
                )}
              </TooltipTrigger>
              <AppTooltipContent side="top">
                <span className="text-sm">{toggleLabel}</span>
              </AppTooltipContent>
            </Tooltip>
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
          role="img"
          aria-label={t("markdown.diagramTitle")}
          data-testid="markdown-mermaid-svg"
          title={t("markdown.doubleClickToExpand")}
          onDoubleClick={() => setFullscreenOpen(true)}
          className="block w-full cursor-zoom-in overflow-x-auto bg-background p-4 text-left [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
          // Mermaid renders sanitized SVG under `securityLevel: "strict"`.
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid strict-mode SVG output is explicitly sandboxed by Mermaid's built-in DOMPurify sanitizer.
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <div className="bg-background">
          {renderError && !showSource && (
            <div className="flex items-start gap-2 border-b border-border-subtle bg-warning-surface px-3 py-2 text-xs text-warning-surface-foreground">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <div className="min-w-0 flex-1 space-y-0.5">
                <div className="font-medium">
                  {t("markdown.mermaidRenderFailed")}
                </div>
                <ScrollableRegion
                  as="pre"
                  label={t("markdown.scrollableErrorDetails")}
                  observeDeps={[renderError]}
                  className="m-0 max-h-20 overflow-auto rounded-sm font-mono whitespace-pre-wrap break-words opacity-85"
                >
                  {renderError}
                </ScrollableRegion>
              </div>
            </div>
          )}
          <ScrollableRegion
            as="pre"
            label={t("markdown.scrollableMermaidSource")}
            observeDeps={[normalizedCode]}
            className="pamu-code-body m-0 overflow-x-auto px-3.5 py-3 font-mono whitespace-pre text-foreground"
          >
            <code>{normalizedCode}</code>
          </ScrollableRegion>
        </div>
      )}

      <MermaidZoomDialog
        open={fullscreenOpen}
        onOpenChange={setFullscreenOpen}
        svg={svg}
        copied={copied}
        onCopySource={() => void copyCode(normalizedCode)}
      />
    </div>
  );
}
