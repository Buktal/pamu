/**
 * Compact non-blocking audit note rendered inline in the turn stream whenever a saved
 * workspace command rule automatically allowed or denied an approval request.
 */

import { ShieldBan, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import { StatusBadge } from "@/components/StatusBadge";
import type { PermissionRuleAuditTurnItem } from "./turnWorkModel";

export interface PermissionRuleAuditRowProps {
  item: PermissionRuleAuditTurnItem;
}

// Renders one flat inline audit row displaying the auto-resolved command and matched rule pattern.
export function PermissionRuleAuditRow({ item }: PermissionRuleAuditRowProps) {
  const { t } = useTranslation();
  const isAllow = item.effect === "allow";

  return (
    <div
      data-testid="permission-rule-audit-row"
      data-effect={item.effect}
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 py-1 text-sm text-muted-foreground"
    >
      {isAllow ? (
        <span className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
          <ShieldCheck className="size-3.5 shrink-0" />
          <span>{t("thread.permissionRuleAuditAllowed")}</span>
        </span>
      ) : (
        <StatusBadge tone="destructive" className="shrink-0">
          <ShieldBan />
          <span>{t("thread.permissionRuleAuditDenied")}</span>
        </StatusBadge>
      )}
      <code
        title={item.command}
        className="min-w-0 truncate font-mono text-xs text-foreground"
      >
        {item.command}
      </code>
      <span
        title={item.pattern}
        className="min-w-0 truncate font-mono text-xs text-subtle-foreground"
      >
        {t("thread.permissionRuleAuditMatched", { pattern: item.pattern })}
      </span>
    </div>
  );
}
