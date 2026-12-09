/**
 * Surface 4: Subagent origin badge mounted at the top of bubbled parent-thread approval
 * and question interaction cards whenever `request.subagentOrigin` is present.
 */

import type { SubagentOrigin } from "@pamu/contracts";
import { Bot } from "lucide-react";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";

export interface SubagentOriginBadgeProps {
  origin: SubagentOrigin;
}

// Renders a prominent origin badge identifying the native subagent that bubbled up an interaction request.
export function SubagentOriginBadge({ origin }: SubagentOriginBadgeProps) {
  const { t } = useTranslation();
  return (
    <StatusBadge
      tone="info"
      data-testid="subagent-origin-badge"
      className="gap-1.5 font-medium"
    >
      <Bot className="size-3 shrink-0" />
      <span>{t("subagents.originBadge", { name: origin.name })}</span>
    </StatusBadge>
  );
}
