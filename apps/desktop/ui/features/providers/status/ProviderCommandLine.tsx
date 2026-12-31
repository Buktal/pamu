/**
 * Compact shell command pill shared by CLI install/upgrade guidance and terminal sign-in hints,
 * keeping the inline copy button visible and optionally exposing a Run in terminal trigger.
 */

import { Check, Copy, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useCopyFeedback } from "@/lib/clipboard";

export interface ProviderCommandLineProps {
  command: string;
  testIdPrefix: string;
  copyLabel?: string;
  onRun?: () => void;
  runLabel?: string;
}

// Renders a recessed monospace command pill with an inline copy button and optional run trigger.
export function ProviderCommandLine({
  command,
  testIdPrefix,
  copyLabel,
  onRun,
  runLabel,
}: ProviderCommandLineProps) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();

  return (
    <div className="inline-flex w-fit max-w-full min-w-0 flex-wrap items-center gap-1.5">
      <div className="inline-flex max-w-full min-w-0 items-center gap-1 rounded-md bg-surface-recessed py-0.5 pr-1 pl-2.5">
        <code
          data-testid={`${testIdPrefix}-command`}
          title={command}
          className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-sm text-foreground"
        >
          {command}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          data-testid={`${testIdPrefix}-copy`}
          aria-label={
            copied
              ? t("provider.copied")
              : (copyLabel ?? t("provider.copyManualCommand"))
          }
          onClick={() => void copy(command)}
        >
          {copied ? <Check className="text-success" /> : <Copy />}
        </Button>
      </div>
      {onRun && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid={`${testIdPrefix}-run`}
          aria-label={runLabel ?? t("provider.runInTerminal")}
          onClick={onRun}
          className="shrink-0"
        >
          <Terminal className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{runLabel ?? t("provider.runInTerminal")}</span>
        </Button>
      )}
    </div>
  );
}
