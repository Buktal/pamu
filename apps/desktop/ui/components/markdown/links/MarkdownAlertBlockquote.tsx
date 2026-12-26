/**
 * Semantic GFM callout alert renderer for `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`,
 * and `[!CAUTION]` blockquotes using DESIGN.md runtime surface tokens.
 */
import { cn } from "cn";
import {
  AlertTriangle,
  Info,
  Lightbulb,
  MessageSquareWarning,
  OctagonAlert,
} from "lucide-react";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import type { TranslationKey } from "@/i18n";
import type { GfmAlertKind } from "@/lib/markdown-links";

type AlertBlockquoteProps = ComponentProps<"blockquote"> & {
  node?: unknown;
  "data-gfm-alert"?: string;
};

interface AlertPresentation {
  labelKey: TranslationKey;
  Icon: typeof Info;
  containerClass: string;
  titleClass: string;
}

const ALERT_PRESENTATIONS: Record<GfmAlertKind, AlertPresentation> = {
  note: {
    labelKey: "markdown.alertNote",
    Icon: Info,
    containerClass: "border-l-info bg-info-surface/40 border-info/25",
    titleClass: "text-info-surface-foreground",
  },
  tip: {
    labelKey: "markdown.alertTip",
    Icon: Lightbulb,
    containerClass: "border-l-success bg-success-surface/40 border-success/25",
    titleClass: "text-success-surface-foreground",
  },
  important: {
    labelKey: "markdown.alertImportant",
    Icon: MessageSquareWarning,
    containerClass: "border-l-primary bg-primary-surface/40 border-primary/25",
    titleClass: "text-primary-surface-foreground",
  },
  warning: {
    labelKey: "markdown.alertWarning",
    Icon: AlertTriangle,
    containerClass: "border-l-warning bg-warning-surface/40 border-warning/25",
    titleClass: "text-warning-surface-foreground",
  },
  caution: {
    labelKey: "markdown.alertCaution",
    Icon: OctagonAlert,
    containerClass:
      "border-l-destructive bg-destructive-surface/40 border-destructive/25",
    titleClass: "text-destructive-surface-foreground",
  },
};

// Renders either a semantic GFM alert callout card or a plain bordered blockquote.
export function MarkdownAlertBlockquote({
  className,
  children,
  node: _node,
  "data-gfm-alert": alertAttr,
  ...props
}: AlertBlockquoteProps) {
  const { t } = useTranslation();
  const kind = alertAttr?.toLowerCase() as GfmAlertKind | undefined;
  const spec = kind ? ALERT_PRESENTATIONS[kind] : undefined;

  if (!spec || !kind) {
    return (
      <blockquote
        className={cn(
          "my-4 border-l-2 border-border pl-3 text-muted-foreground [&_p]:my-0 [&_p+p]:mt-2",
          className,
        )}
        {...props}
      >
        {children}
      </blockquote>
    );
  }

  const { Icon } = spec;

  return (
    <aside
      role="note"
      data-gfm-alert={kind}
      className={cn(
        "my-4 rounded-r-xl rounded-l-xs border border-l-2 px-3.5 py-2.5 text-foreground [&_p]:my-1 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0",
        spec.containerClass,
        className,
      )}
    >
      <div
        data-markdown-code-chrome=""
        className={cn(
          "mb-1 flex items-center gap-1.5 text-sm font-medium select-none",
          spec.titleClass,
        )}
      >
        <Icon className="size-4 shrink-0" aria-hidden="true" />
        <span>{t(spec.labelKey)}</span>
      </div>
      <div className="min-w-0 text-base leading-[1.65] text-foreground">
        {children}
      </div>
    </aside>
  );
}
