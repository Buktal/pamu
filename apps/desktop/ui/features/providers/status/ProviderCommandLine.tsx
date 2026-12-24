/**
 * Compact copyable shell command row with an optional integrated-terminal handoff action,
 * shared by install/upgrade guidance and sign-in command hints.
 */

import { Check, Copy, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useCopyFeedback } from "@/lib/useCopyFeedback";

export interface ProviderCommandLineProps {
  command: string;
  testIdPrefix: string;
  copyLabel?: string;
  runDisabled?: boolean;
  onRunInTerminal?: (command: string) => void;
}

// Renders one monospace command with copy and optional run-in-terminal actions.
export function ProviderCommandLine({
  command,
  testIdPrefix,
  copyLabel,
  runDisabled = false,
  onRunInTerminal,
}: ProviderCommandLineProps) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();

  return (
    <div className="flex min-w-0 items-center gap-1 rounded-md border border-border-subtle bg-card py-1 pr-1 pl-2.5">
      <code
        data-testid={`${testIdPrefix}-command`}
        title={command}
        className="min-w-0 flex-1 truncate font-mono text-xs text-foreground"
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
      {onRunInTerminal && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          disabled={runDisabled}
          data-testid={`${testIdPrefix}-run-terminal`}
          onClick={() => onRunInTerminal(command)}
        >
          <Terminal data-icon="inline-start" />
          {t("provider.runInTerminal")}
        </Button>
      )}
    </div>
  );
}
