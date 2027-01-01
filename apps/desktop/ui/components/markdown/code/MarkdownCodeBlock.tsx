/**
 * Markdown fenced code block with stable streaming monospace rendering,
 * seamless Shiki 4 dual-theme highlighting on completion without clearing active text selection,
 * line-wrap toggle, and single-trailing-newline-trimmed clipboard copy.
 */

import { cn } from "cn";
import { WrapText } from "lucide-react";
import { Fragment, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  useMarkdownWorkspaceContext,
  WorkspaceInteractiveTarget,
} from "@/components/markdown/links";
import { MarkdownCopyIconButton } from "@/components/markdown/MarkdownCopyIconButton";
import { trimTrailingSingleNewline } from "@/components/markdown/markdownSafety";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { ScrollableRegion } from "@/components/scrollable-region";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  isLikelyAuthoredFileTitle,
  parseCodeFenceTitle,
  resolveWorkspaceMarkdownTarget,
} from "@/lib/markdown-links";
import {
  type CodeThemeMode,
  type HighlightedCodeLine,
  type HighlightedCodeResult,
  normalizeCodeLanguage,
} from "./shikiHighlighter";
import { useSelectionSafeHighlight } from "./useSelectionSafeHighlight";

interface MarkdownCodeBlockProps {
  code: string;
  language?: string;
  fenceMeta?: string;
  isIncomplete?: boolean;
  themeMode: CodeThemeMode;
}

const SHIKI_FONT_ITALIC = 1;
const SHIKI_FONT_BOLD = 2;
const SHIKI_FONT_UNDERLINE = 4;

const CODE_ICON_FILENAMES: Readonly<Record<string, string>> = {
  typescript: "snippet.ts",
  javascript: "snippet.js",
  python: "snippet.py",
  rust: "snippet.rs",
  powershell: "snippet.ps1",
  pwsh: "snippet.ps1",
  kotlin: "snippet.kt",
  shell: "snippet.sh",
  bash: "snippet.sh",
  zsh: "snippet.sh",
  sh: "snippet.sh",
  csharp: "snippet.cs",
  "c++": "snippet.cpp",
  golang: "snippet.go",
  ruby: "snippet.rb",
  markdown: "snippet.md",
  yaml: "snippet.yaml",
  yml: "snippet.yaml",
  dockerfile: "Dockerfile",
  docker: "Dockerfile",
  makefile: "Makefile",
  make: "Makefile",
  terraform: "snippet.tf",
  hcl: "snippet.tf",
  protobuf: "snippet.proto",
  objectivec: "snippet.m",
  "objective-c": "snippet.m",
  elixir: "snippet.ex",
  erlang: "snippet.erl",
  haskell: "snippet.hs",
  ocaml: "snippet.ml",
  clojure: "snippet.clj",
  julia: "snippet.jl",
  text: "snippet.txt",
  plaintext: "snippet.txt",
};

// Maps normalized Shiki fence language names to representative filenames for Material file icons.
function resolveCodeIconFileName(language: string): string {
  const key = language.toLowerCase();
  return CODE_ICON_FILENAMES[key] ?? `snippet.${key}`;
}

// Renders inline tokenized spans for a single Shiki-highlighted line.
export function ShikiTokenSpans({ line }: { line: HighlightedCodeLine }) {
  return (
    <>
      {line.tokens.map((token) => {
        const styleFlag = token.fontStyle ?? 0;
        return (
          <span
            key={`tok-${line.lineNumber}-${token.offset}`}
            style={token.color ? { color: token.color } : undefined}
            className={cn(
              (styleFlag & SHIKI_FONT_ITALIC) !== 0 && "italic",
              (styleFlag & SHIKI_FONT_BOLD) !== 0 && "font-semibold",
              (styleFlag & SHIKI_FONT_UNDERLINE) !== 0 && "underline",
            )}
          >
            {token.content}
          </span>
        );
      })}
    </>
  );
}

// Renders tokenized Shiki lines as inline spans separated by exact '\n' characters so manual copy matches plain text.
function MarkdownHighlightedCode({
  result,
}: {
  result: HighlightedCodeResult;
}) {
  return (
    <>
      {result.lines.map((line) => {
        const isLastLine = line.lineNumber === result.lines.length;
        return (
          <Fragment key={`line-${line.lineNumber}`}>
            <ShikiTokenSpans line={line} />
            {isLastLine ? null : "\n"}
          </Fragment>
        );
      })}
    </>
  );
}

// Renders a fenced Markdown code block with header controls and deferred selection-safe Shiki highlighting.
export function MarkdownCodeBlock({
  code,
  language,
  fenceMeta,
  isIncomplete = false,
  themeMode,
}: MarkdownCodeBlockProps) {
  const { t } = useTranslation();
  const workspaceCtx = useMarkdownWorkspaceContext();
  const normalizedCode = trimTrailingSingleNewline(code);
  const normalizedLanguage = normalizeCodeLanguage(language);
  const fenceTitle = parseCodeFenceTitle(fenceMeta);
  const fenceTarget =
    fenceTitle && workspaceCtx && isLikelyAuthoredFileTitle(fenceTitle)
      ? resolveWorkspaceMarkdownTarget(
          fenceTitle,
          workspaceCtx.executionPath,
          workspaceCtx.baseDir,
        )
      : null;
  const highlightEnabled = !isIncomplete && normalizedLanguage !== "text";

  const [wrapped, setWrapped] = useState(false);
  const [copied, copyText] = useCopyFeedback();
  const preRef = useRef<HTMLPreElement | null>(null);
  const highlighted = useSelectionSafeHighlight(
    normalizedCode,
    normalizedLanguage,
    themeMode,
    highlightEnabled,
    preRef,
  );

  const wrapLabel = wrapped
    ? t("markdown.codeDisableWrap")
    : t("markdown.codeEnableWrap");
  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyCode");
  const headerIconName =
    fenceTitle ?? resolveCodeIconFileName(normalizedLanguage);
  const headerLabel = fenceTitle ?? normalizedLanguage;

  return (
    <div
      data-markdown-code-block=""
      data-language={normalizedLanguage}
      data-incomplete={isIncomplete ? "true" : "false"}
      data-highlighted={highlighted ? "true" : "false"}
      className="my-4 overflow-hidden rounded-xl border border-border bg-card text-foreground"
    >
      <div
        data-markdown-code-chrome=""
        className="flex items-center justify-between gap-2 px-3 py-2 text-base text-muted-foreground"
      >
        {fenceTarget && workspaceCtx ? (
          <WorkspaceInteractiveTarget
            ctx={workspaceCtx}
            target={fenceTarget}
            tooltipText={fenceTarget.relativePath}
            dataAttrs={{ "data-testid": "code-block-title-link" }}
            className="inline-flex min-w-0 cursor-pointer items-center gap-1.5 rounded-sm font-mono text-sm text-foreground transition-colors hover:text-primary-surface-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <WorkspaceFileIcon
              name={headerIconName}
              kind="file"
              className="size-4 shrink-0"
            />
            <span className="truncate">{headerLabel}</span>
          </WorkspaceInteractiveTarget>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1.5 select-none">
            <WorkspaceFileIcon
              name={headerIconName}
              kind="file"
              className="size-4 shrink-0"
            />
            <span
              className={cn(
                "truncate font-mono text-sm",
                !fenceTitle && "lowercase",
              )}
            >
              {headerLabel}
            </span>
          </span>
        )}

        <div className="flex shrink-0 items-center gap-1">
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={wrapLabel}
                  aria-pressed={wrapped}
                  onClick={() => setWrapped((current) => !current)}
                  className={cn(
                    "text-muted-foreground hover:bg-surface-hover hover:text-foreground",
                    wrapped && "bg-selected text-foreground",
                  )}
                />
              }
            >
              <WrapText className="size-3.5" />
            </TooltipTrigger>
            <AppTooltipContent side="top">
              <span className="text-sm">{wrapLabel}</span>
            </AppTooltipContent>
          </Tooltip>

          <MarkdownCopyIconButton
            copied={copied}
            label={copyLabel}
            onClick={() => void copyText(normalizedCode)}
          />
        </div>
      </div>

      <ScrollableRegion
        as="pre"
        ref={preRef}
        label={t("markdown.scrollableCodeBlock")}
        disabled={wrapped}
        observeDeps={[normalizedCode]}
        className={cn(
          "pamu-code-body m-0 px-3.5 py-3 font-mono text-foreground",
          wrapped
            ? "overflow-x-hidden whitespace-pre-wrap break-words"
            : "overflow-x-auto whitespace-pre",
        )}
      >
        <code className="block min-w-0 font-mono">
          {highlighted ? (
            <MarkdownHighlightedCode result={highlighted} />
          ) : (
            normalizedCode
          )}
        </code>
      </ScrollableRegion>
    </div>
  );
}
