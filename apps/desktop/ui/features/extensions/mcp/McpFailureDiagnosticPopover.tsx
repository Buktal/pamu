/**
 * Actionable failure-advice popover for external MCP server rows.
 * Renders a concise inline failure summary alongside a trigger that opens a structured
 * diagnostic popover with failedStage, troubleshooting guidance, Pamu Error ID, missing
 * environment variable names, actionable Edit/Retry buttons, and one-click redacted copy.
 */
import type { McpFailureDiagnostic } from "@pamu/contracts";
import { Check, Copy, Info, LoaderCircle, Pencil, PlugZap } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button, Pressable } from "@/components/Button";
import { AppPopoverContent } from "@/components/Overlays";
import { Popover, PopoverTrigger } from "@/components/ui/popover";
import { useCopyFeedback } from "@/lib/clipboard";
import { stripWindowsVerbatimPrefix } from "@/lib/executionRoot";
import { failureHintKeyForKind } from "./mcpHelpers";

export interface McpFailureDiagnosticBodyProps {
  diagnostic: McpFailureDiagnostic;
  copied?: boolean;
  retrying?: boolean;
  onCopyStderr?: () => void;
  onEdit?: () => void;
  onRetry?: () => void;
}

export interface McpFailureDiagnosticPopoverProps {
  serverName: string;
  diagnostic: McpFailureDiagnostic;
  retrying?: boolean;
  onCopyText?: (text: string) => Promise<void> | void;
  onEdit?: () => void;
  onRetry?: () => void;
}

// Formats a redacted plain-text diagnostic report suitable for clipboard sharing.
function formatRedactedDiagnosticPayload(
  diagnostic: McpFailureDiagnostic,
  advice: string,
): string {
  return [
    `Error ID: ${diagnostic.errorId}`,
    `Stage: ${diagnostic.failedStage}`,
    `Summary: ${stripWindowsVerbatimPrefix(diagnostic.summary)}`,
    `Advice: ${advice}`,
    diagnostic.missingEnvVars.length > 0
      ? `Missing env: ${diagnostic.missingEnvVars.join(", ")}`
      : "",
    diagnostic.stderrTail ? `Details:\n${diagnostic.stderrTail}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// Pure presentational diagnostic advice body exported for unit tests and popover rendering.
export function McpFailureDiagnosticBody({
  diagnostic,
  copied = false,
  retrying = false,
  onCopyStderr,
  onEdit,
  onRetry,
}: McpFailureDiagnosticBodyProps) {
  const { t } = useTranslation();
  const cleanedSummary = stripWindowsVerbatimPrefix(diagnostic.summary);
  const adviceText = t(failureHintKeyForKind(diagnostic.kind));

  return (
    <div
      data-testid="mcp-failure-diagnostic-body"
      className="flex flex-col gap-3 p-3.5 text-sm"
    >
      <div className="flex items-center justify-between gap-2 border-b border-border-subtle pb-2">
        <span className="text-base font-medium text-foreground">
          {t("extensions.mcp.diagnosticTitle")}
        </span>
        <div className="flex shrink-0 items-center gap-1.5">
          <span
            data-testid="mcp-diagnostic-error-id"
            className="rounded-md bg-destructive-surface px-2 py-0.5 font-mono text-xs font-medium text-destructive-surface-foreground"
          >
            {diagnostic.errorId}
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
                  ? t("externalMcp.diagnostic.copiedDetailsAction")
                  : t("externalMcp.diagnostic.copyDetailsAction")}
              </span>
            </Button>
          )}
        </div>
      </div>

      <p className="rounded-md bg-surface-recessed px-2.5 py-1.5 font-mono text-xs break-words text-foreground">
        {cleanedSummary}
      </p>

      <dl className="flex flex-col divide-y divide-border/50">
        <div className="flex items-baseline justify-between gap-2 py-1.5 first:pt-0">
          <dt className="text-muted-foreground">
            {t("extensions.mcp.diagnosticStageLabel")}
          </dt>
          <dd
            data-testid="mcp-diagnostic-stage"
            className="font-medium text-foreground"
          >
            {t(`extensions.mcp.stageLabel.${diagnostic.failedStage}`)}
          </dd>
        </div>

        <div className="flex flex-col gap-1 py-1.5 last:pb-0">
          <dt className="font-medium text-muted-foreground">
            {t("extensions.mcp.diagnosticHintLabel")}
          </dt>
          <dd className="text-foreground">{adviceText}</dd>
        </div>
      </dl>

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
          <span className="font-medium text-muted-foreground">
            {t("extensions.mcp.diagnosticStderrLabel")}
          </span>
          <pre
            data-testid="mcp-diagnostic-stderr"
            className="max-h-36 overflow-auto whitespace-pre-wrap break-words [overflow-wrap:anywhere] rounded-lg bg-surface-recessed p-2.5 font-mono text-xs text-foreground"
          >
            {diagnostic.stderrTail}
          </pre>
        </div>
      )}

      {(onEdit || onRetry) && (
        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border-subtle pt-2.5">
          {onEdit && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              data-testid="mcp-diagnostic-action-edit"
              onClick={onEdit}
            >
              <Pencil data-icon="inline-start" />
              {t("externalMcp.diagnostic.editSettingsAction")}
            </Button>
          )}
          {onRetry && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled={retrying}
              data-testid="mcp-diagnostic-action-retry"
              onClick={onRetry}
            >
              {retrying ? (
                <LoaderCircle
                  data-icon="inline-start"
                  className="animate-spin motion-reduce:animate-none"
                />
              ) : (
                <PlugZap data-icon="inline-start" />
              )}
              {retrying
                ? t("externalMcp.diagnostic.retryingTestAction")
                : t("externalMcp.diagnostic.retryTestAction")}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

// Inline failure summary row paired with an accessible Popover trigger showing actionable fix advice.
export function McpFailureDiagnosticPopover({
  serverName,
  diagnostic,
  retrying = false,
  onCopyText,
  onEdit,
  onRetry,
}: McpFailureDiagnosticPopoverProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [copied, copyToClipboard] = useCopyFeedback(1800);

  const handleCopy = async () => {
    const payload = formatRedactedDiagnosticPayload(
      diagnostic,
      t(failureHintKeyForKind(diagnostic.kind)),
    );
    if (onCopyText) {
      await onCopyText(payload);
    } else {
      await copyToClipboard(payload);
    }
  };

  return (
    <div
      data-testid="mcp-inline-failure-row"
      className="flex items-center gap-1.5 text-sm text-destructive-surface-foreground"
    >
      <span className="min-w-0 truncate">
        {stripWindowsVerbatimPrefix(diagnostic.summary)}
      </span>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger
          render={
            <Pressable
              type="button"
              data-testid="mcp-diagnostic-trigger"
              aria-label={t("extensions.mcp.diagnosticTriggerAria", {
                name: serverName,
              })}
              onClick={(event) => event.stopPropagation()}
              className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-xs font-medium text-destructive-surface-foreground transition-colors hover:bg-destructive-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            />
          }
        >
          <Info className="size-3.5 shrink-0" />
          <span>{t("externalMcp.diagnostic.viewAdvice")}</span>
        </PopoverTrigger>
        <AppPopoverContent
          align="start"
          side="bottom"
          className="w-96 max-w-[calc(100vw-2rem)] p-0"
        >
          <McpFailureDiagnosticBody
            diagnostic={diagnostic}
            copied={copied}
            retrying={retrying}
            onCopyStderr={() => void handleCopy()}
            onEdit={
              onEdit
                ? () => {
                    setOpen(false);
                    onEdit();
                  }
                : undefined
            }
            onRetry={
              onRetry
                ? () => {
                    setOpen(false);
                    onRetry();
                  }
                : undefined
            }
          />
        </AppPopoverContent>
      </Popover>
    </div>
  );
}
