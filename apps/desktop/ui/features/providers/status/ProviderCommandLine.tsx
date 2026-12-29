/**
 * Compact copy-only shell command pill shared by CLI install/upgrade guidance
 * and terminal sign-in hints without cross-feature terminal jump controls.
 */

import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { useCopyFeedback } from "@/lib/clipboard";

export interface ProviderCommandLineProps {
  command: string;
  testIdPrefix: string;
  copyLabel?: string;
}

// Renders a recessed monospace command pill with a single inline copy button.
export function ProviderCommandLine({
  command,
  testIdPrefix,
  copyLabel,
}: ProviderCommandLineProps) {
  const { t } = useTranslation();
  const [copied, copy] = useCopyFeedback();

  return (
    <div className="inline-flex w-fit max-w-full min-w-0 items-center gap-1 rounded-md border border-border bg-surface py-0.5 pr-1 pl-2.5">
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
  );
}
