/**
 * Failure diagnostics popover for external MCP server rows.
 * Renders the inline one-line localized reason alongside an info button that opens a structured
 * diagnostic popover with failedStage, troubleshooting hint, Pamu Error ID, missing env vars,
 * and a one-click copyable 4 KiB redacted stderr tail.
 */
import type { McpFailureDiagnostic } from "@pamu/contracts";
import { Check, Copy, Info } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { stripWindowsVerbatimPrefix } from "@/lib/executionRoot";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { failureHintKeyForKind } from "./mcpHelpers";

export interface McpFailureDiagnosticBodyProps {
  diagnostic: McpFailureDiagnostic;
  copied?: boolean;
  onCopyStderr?: () => void;
}

export interface McpFailureDiagnosticPopoverProps {
  serverName: string;
  diagnostic: McpFailureDiagnostic;
  onCopyText?: (text: string) => Promise<void> | void;
}

// Pure presentational diagnostic detail body exported for unit tests and popover rendering.
export function McpFailureDiagnosticBody({
  diagnostic,
  copied = false,
  onCopyStderr,
}: McpFailureDiagnosticBodyProps) {
  const { t } = useTranslation();
  const cleanedSummary = stripWindowsVerbatimPrefix(diagnostic.summary);

  return (
    <div
      data-testid="mcp-failure-diagnostic-body"
      className="flex flex-col gap-3 p-3.5 text-xs"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
        <span className="font-medium text-foreground">
          {t("extensions.mcp.diagnosticTitle")}
        </span>
        <span
          data-testid="mcp-diagnostic-error-id"
          className="rounded-md bg-destructive-surface px-2 py-0.5 font-mono text-xs font-medium text-destructive-surface-foreground"
        >
          {diagnostic.errorId}
        </span>
      </div>

      <p className="rounded-md border border-border-subtle bg-surface px-2.5 py-1.5 font-mono text-xs break-words text-foreground">
        {cleanedSummary}
      </p>

      <div className="grid grid-cols-1 gap-2 rounded-lg bg-surface p-2.5">
        <div className="flex items-baseline justify-between gap-2">
          <span className="text-muted-foreground">
            {t("extensions.mcp.diagnosticStageLabel")}
          </span>
          <span
            data-testid="mcp-diagnostic-stage"
            className="font-medium text-foreground"
          >
            {t(`extensions.mcp.stageLabel.${diagnostic.failedStage}`)}
          </span>
        </div>

        <div className="flex items-baseline justify-between gap-2">
          <span className="text-muted-foreground">
            {t("extensions.mcp.diagnosticErrorIdLabel")}
          </span>
          <span className="font-mono text-foreground">
            {diagnostic.errorId}
          </span>
        </div>
      </div>

      <div className="flex flex-col gap-1">
        <span className="font-medium text-muted-foreground">
          {t("extensions.mcp.diagnosticHintLabel")}
        </span>
        <p className="text-muted-foreground">
          {t(failureHintKeyForKind(diagnostic.kind))}
        </p>
      </div>

      {diagnostic.missingEnvVars.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="font-medium text-muted-foreground">
            {t("extensions.mcp.diagnosticMissingEnvLabel")}
          </span>
          <div className="flex flex-wrap gap-1.5">
            {diagnostic.missingEnvVars.map((envName) => (
              <span
                key={envName}
                className="rounded-md bg-warning-surface px-1.5 py-0.5 font-mono text-xs text-warning-surface-foreground"
              >
                {envName}
              </span>
            ))}
          </div>
        </div>
      )}

      {diagnostic.stderrTail && (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-medium text-muted-foreground">
              {t("extensions.mcp.diagnosticStderrLabel")}
            </span>
            {onCopyStderr && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-testid="mcp-diagnostic-copy-stderr"
                onClick={onCopyStderr}
                className="h-6 gap-1 px-2 text-xs"
              >
                {copied ? (
                  <Check className="size-3 text-success" />
                ) : (
                  <Copy className="size-3" />
                )}
                <span>
                  {copied
                    ? t("extensions.mcp.copiedDiagnostic")
                    : t("extensions.mcp.copyDiagnostic")}
                </span>
              </Button>
            )}
          </div>
          <pre
            data-testid="mcp-diagnostic-stderr"
            className="max-h-36 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border-subtle bg-surface p-2.5 font-mono text-xs text-foreground"
          >
            {diagnostic.stderrTail}
          </pre>
        </div>
      )}
    </div>
  );
}

// Inline failure summary row paired with an accessible Popover trigger showing full redacted diagnostics.
export function McpFailureDiagnosticPopover({
  serverName,
  diagnostic,
  onCopyText,
}: McpFailureDiagnosticPopoverProps) {
  const { t } = useTranslation();
  const [copied, copyToClipboard] = useCopyFeedback(1800);

  const handleCopy = async () => {
    const payload = [
      `Error ID: ${diagnostic.errorId}`,
      `Stage: ${diagnostic.failedStage}`,
      `Summary: ${diagnostic.summary}`,
      diagnostic.stderrTail ? `stderr:\n${diagnostic.stderrTail}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    if (onCopyText) {
      await onCopyText(payload);
    } else {
      await copyToClipboard(payload);
    }
  };

  return (
    <div
      data-testid="mcp-inline-failure-row"
      className="flex items-center gap-1.5 text-xs text-destructive"
    >
      <span className="truncate">
        {stripWindowsVerbatimPrefix(diagnostic.summary)}
      </span>
      <Popover>
        <PopoverTrigger
          render={
            <Pressable
              type="button"
              data-testid="mcp-diagnostic-trigger"
              aria-label={t("extensions.mcp.diagnosticTriggerAria", {
                name: serverName,
              })}
              onClick={(event) => event.stopPropagation()}
              className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md text-destructive transition-colors hover:bg-destructive-surface"
            />
          }
        >
          <Info className="size-3.5" />
        </PopoverTrigger>
        <AppPopoverContent align="start" side="bottom" className="w-96 p-0">
          <McpFailureDiagnosticBody
            diagnostic={diagnostic}
            copied={copied}
            onCopyStderr={() => void handleCopy()}
          />
        </AppPopoverContent>
      </Popover>
    </div>
  );
}
