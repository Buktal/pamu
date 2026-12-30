/**
 * Compact non-blocking audit note rendered in the turn stream whenever a saved
 * workspace command rule automatically allowed or denied an approval request.
 */

import { cn } from "cn";
import { ShieldBan, ShieldCheck } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { PermissionRuleAuditTurnItem } from "./turnWorkModel";

export interface PermissionRuleAuditRowProps {
  item: PermissionRuleAuditTurnItem;
}

// Renders one compact inline audit row displaying the auto-resolved command and matched rule pattern.
export function PermissionRuleAuditRow({ item }: PermissionRuleAuditRowProps) {
  const { t } = useTranslation();
  const isAllow = item.effect === "allow";

  return (
    <div
      data-testid="permission-rule-audit-row"
      data-effect={item.effect}
      className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border/60 bg-surface/60 px-2.5 py-1.5 text-sm text-muted-foreground"
    >
      <span
        className={cn(
          "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium",
          isAllow
            ? "bg-success-surface text-success-surface-foreground"
            : "bg-destructive-surface text-destructive-surface-foreground",
        )}
      >
        {isAllow ? (
          <ShieldCheck className="size-3.5 shrink-0" />
        ) : (
          <ShieldBan className="size-3.5 shrink-0" />
        )}
        {isAllow
          ? t("thread.permissionRuleAuditAllowed")
          : t("thread.permissionRuleAuditDenied")}
      </span>
      <code className="min-w-0 truncate font-mono text-xs text-foreground">
        {item.command}
      </code>
      <span className="shrink-0 text-xs text-subtle-foreground">
        {t("thread.permissionRuleAuditMatched", { pattern: item.pattern })}
      </span>
    </div>
  );
}
