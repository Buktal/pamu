/**
 * Shared compact collapsible warning strip surfacing domain-scoped discovery errors and warnings
 * on Settings -> MCP servers, Skills, and Rules. Built on `@/components/motion` Collapsible primitives
 * and renders nothing when healthy.
 */
import type { ExtensionDiscoveryDiagnostic } from "@pamu/contracts";
import { cn } from "cn";
import { AlertTriangle, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  Collapsible,
  CollapsibleTrigger,
  SmoothCollapsibleContent,
} from "@/components/motion";
import type { TranslationKey } from "@/i18n";
import { summarizeDiagnostics } from "./skillHelpers";

const DIAGNOSTIC_CODE_LABEL_KEYS: Readonly<Record<string, TranslationKey>> = {
  rule_root_unreadable: "extensions.diagnosticCode.rule_root_unreadable",
  rule_unreadable: "extensions.diagnosticCode.rule_unreadable",
  rules_truncated: "extensions.diagnosticCode.rules_truncated",
  skill_root_unreadable: "extensions.diagnosticCode.skill_root_unreadable",
  skill_unreadable: "extensions.diagnosticCode.skill_unreadable",
  skill_frontmatter_invalid:
    "extensions.diagnosticCode.skill_frontmatter_invalid",
  skills_truncated: "extensions.diagnosticCode.skills_truncated",
  symlink_escape: "extensions.diagnosticCode.symlink_escape",
  native_mcp_parse_failed: "extensions.diagnosticCode.native_mcp_parse_failed",
  native_mcp_too_large: "extensions.diagnosticCode.native_mcp_too_large",
  native_mcp_unreadable: "extensions.diagnosticCode.native_mcp_unreadable",
};

export interface ExtensionsDiagnosticsAlertProps {
  kind: "skills" | "rules" | "mcp";
  diagnostics: readonly ExtensionDiscoveryDiagnostic[];
}

// Renders a domain-scoped collapsible warning strip when discovery diagnostics are present.
export function ExtensionsDiagnosticsAlert({
  kind,
  diagnostics,
}: ExtensionsDiagnosticsAlertProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const counts = summarizeDiagnostics(diagnostics);
  if (counts.total === 0) return null;

  const title =
    kind === "skills"
      ? t("extensions.skills.diagnosticsBanner", {
          errors: counts.errors,
          warnings: counts.warnings,
        })
      : kind === "rules"
        ? t("extensions.rules.diagnosticsBanner", {
            errors: counts.errors,
            warnings: counts.warnings,
          })
        : t("extensions.mcp.diagnosticsBanner", {
            errors: counts.errors,
            warnings: counts.warnings,
          });

  return (
    <Collapsible
      open={expanded}
      onOpenChange={setExpanded}
      role="alert"
      data-testid="extensions-diagnostics-banner"
      className="overflow-hidden rounded-lg border border-warning/30 bg-warning-surface text-warning-surface-foreground"
    >
      <CollapsibleTrigger
        render={
          <Pressable
            type="button"
            data-testid="extensions-diagnostics-toggle"
            className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium transition-colors hover:bg-warning/10"
          />
        }
      >
        {expanded ? (
          <ChevronDown className="size-3.5 shrink-0" aria-hidden="true" />
        ) : (
          <ChevronRight className="size-3.5 shrink-0" aria-hidden="true" />
        )}
        <AlertTriangle className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </CollapsibleTrigger>

      <SmoothCollapsibleContent>
        <ul className="flex max-h-44 flex-col gap-2 overflow-y-auto border-t border-warning/25 px-3 py-2.5 text-sm">
          {diagnostics.map((item, index) => {
            const labelKey = DIAGNOSTIC_CODE_LABEL_KEYS[item.code];
            const codeLabel = labelKey ? t(labelKey) : item.code;
            const trimmedMessage = item.message.trim();
            return (
              <li
                key={`${item.domain}-${item.code}-${item.path ?? index}`}
                className="flex min-w-0 flex-col gap-0.5"
              >
                <div className="flex flex-wrap items-baseline gap-2">
                  <span
                    className={cn(
                      "shrink-0 text-xs font-semibold",
                      item.severity === "error"
                        ? "text-destructive-surface-foreground"
                        : "text-warning-surface-foreground",
                    )}
                  >
                    {t(`extensions.diagnosticsSeverity.${item.severity}`)}
                  </span>
                  <span className="text-xs font-medium text-foreground">
                    {codeLabel}
                  </span>
                  {item.path && (
                    <span className="break-all font-mono text-xs text-subtle-foreground">
                      {item.path}
                    </span>
                  )}
                </div>
                {trimmedMessage.length > 0 && trimmedMessage !== codeLabel && (
                  <p className="m-0 wrap-break-word text-xs text-muted-foreground">
                    {trimmedMessage}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </SmoothCollapsibleContent>
    </Collapsible>
  );
}
