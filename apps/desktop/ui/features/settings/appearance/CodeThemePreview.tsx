/**
 * Side-by-side Light and Dark syntax-highlighted code preview cards for Settings -> Appearance.
 * Reuses Pamu's worker-backed Shiki highlighter and curated GitHub themes on scoped target
 * surfaces so changing code font size updates both previews live with zero re-tokenization.
 */

import { cn } from "cn";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import {
  type CodeThemeMode,
  ShikiTokenSpans,
  useSelectionSafeHighlight,
} from "@/components/markdown";
import { useResolvedThemeMode } from "@/lib/theme";

const PREVIEW_SAMPLE_CODE = `interface ThemeConfig {
  mode: "system" | "light" | "dark";
  fontSize: number;
}

export const preview: ThemeConfig = { mode: "dark", fontSize: 13 };`;

const PREVIEW_SAMPLE_LINES = PREVIEW_SAMPLE_CODE.split("\n").map(
  (text, idx) => ({ lineNumber: idx + 1, text }),
);

interface CodePreviewCardProps {
  mode: CodeThemeMode;
  title: string;
  themeLabel: string;
  isActive: boolean;
}

// Renders one scoped Light or Dark syntax-highlighted preview card without nested chrome.
function CodePreviewCard({
  mode,
  title,
  themeLabel,
  isActive,
}: CodePreviewCardProps) {
  const { t } = useTranslation();
  const preRef = useRef<HTMLPreElement | null>(null);
  const highlighted = useSelectionSafeHighlight(
    PREVIEW_SAMPLE_CODE,
    "typescript",
    mode,
    true,
    preRef,
  );

  return (
    <section
      data-testid={`code-preview-${mode}`}
      data-active={isActive ? "true" : undefined}
      aria-label={`${title} ${themeLabel}`}
      className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2.5">
        <div className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-base font-medium text-foreground">
            {title}
          </span>
          <span className="truncate text-sm text-subtle-foreground">
            {themeLabel}
          </span>
        </div>
        {isActive && (
          <span className="shrink-0 text-sm font-medium text-primary-surface-foreground">
            {t("settings.codePreviewActive")}
          </span>
        )}
      </div>

      <div className="p-2.5">
        <div
          className={cn(
            "overflow-hidden rounded-lg px-3 py-2.5",
            mode === "dark"
              ? "pamu-code-preview-dark"
              : "pamu-code-preview-light",
          )}
        >
          <pre
            ref={preRef}
            className="pamu-code-body m-0 overflow-x-auto font-mono"
          >
            <code className="block min-w-0 font-mono">
              {highlighted
                ? highlighted.lines.map((line) => (
                    <div
                      key={`line-${line.lineNumber}`}
                      className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3"
                    >
                      <span
                        aria-hidden="true"
                        className="pamu-code-preview-line-number text-right tabular-nums select-none"
                      >
                        {line.lineNumber}
                      </span>
                      <span className="whitespace-pre">
                        <ShikiTokenSpans line={line} />
                      </span>
                    </div>
                  ))
                : PREVIEW_SAMPLE_LINES.map((line) => (
                    <div
                      key={`plain-${line.lineNumber}`}
                      className="grid grid-cols-[1.25rem_minmax(0,1fr)] gap-x-3"
                    >
                      <span
                        aria-hidden="true"
                        className="pamu-code-preview-line-number text-right tabular-nums select-none"
                      >
                        {line.lineNumber}
                      </span>
                      <span className="whitespace-pre">{line.text}</span>
                    </div>
                  ))}
            </code>
          </pre>
        </div>
      </div>
    </section>
  );
}

// Renders dual Light/Dark code preview cards synchronized with the active resolved theme.
export function CodeThemePreviewPair() {
  const { t } = useTranslation();
  const activeMode = useResolvedThemeMode();

  return (
    <div
      data-testid="code-font-size-preview"
      className="grid grid-cols-1 gap-4 sm:grid-cols-2"
    >
      <CodePreviewCard
        mode="light"
        title={t("settings.codePreviewLight")}
        themeLabel="GitHub Light"
        isActive={activeMode === "light"}
      />
      <CodePreviewCard
        mode="dark"
        title={t("settings.codePreviewDark")}
        themeLabel="GitHub Dark"
        isActive={activeMode === "dark"}
      />
    </div>
  );
}
