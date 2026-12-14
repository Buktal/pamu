/**
 * Renders Markdown images safely under strict CSP: external http(s) images become domain-labeled
 * placeholder cards with host-open and copy actions, avoiding any automatic external image fetches.
 */

import { cn } from "cn";
import { ExternalLink, Image as ImageIcon, ImageOff } from "lucide-react";
import { useTranslation } from "react-i18next";
import { openExternalUrl } from "@/agent/shell";
import { Button } from "@/components/Button";
import { useCopyFeedback } from "@/lib/useCopyFeedback";
import { appToast } from "@/state";
import { MarkdownCopyIconButton } from "./MarkdownCopyIconButton";
import { classifyMarkdownImageSource } from "./markdownSafety";

interface MarkdownExternalImageCardProps {
  src?: string;
  alt?: string;
  className?: string;
}

// Renders safe inline images, external domain placeholder cards, or blocked-image badges without external fetches.
export function MarkdownExternalImageCard({
  src,
  alt,
  className,
}: MarkdownExternalImageCardProps) {
  const { t } = useTranslation();
  const [copied, copyText] = useCopyFeedback();
  const classified = classifyMarkdownImageSource(src);

  if (classified.kind === "inline-safe") {
    return (
      <img
        src={classified.url}
        alt={alt ?? ""}
        loading="lazy"
        className={cn(
          "my-2 max-h-80 max-w-full rounded-xl border border-border object-contain",
          className,
        )}
      />
    );
  }

  if (classified.kind === "blocked") {
    return (
      <span
        data-markdown-blocked-image=""
        className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-border-subtle bg-surface px-2.5 py-1 text-xs text-muted-foreground"
      >
        <ImageOff className="size-3.5 shrink-0" />
        <span>{alt?.trim() || t("markdown.blockedImageLabel")}</span>
      </span>
    );
  }

  const label = alt?.trim() || t("markdown.externalImageFallbackTitle");
  const copyLabel = copied ? t("markdown.copied") : t("markdown.copyLink");

  return (
    <span
      data-markdown-external-image=""
      data-image-host={classified.hostLabel}
      className={cn(
        "my-2 flex w-full max-w-xl items-center justify-between gap-3 rounded-xl border border-border bg-panel px-3.5 py-2.5 text-left",
        className,
      )}
    >
      <span className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border-subtle bg-surface text-muted-foreground">
          <ImageIcon className="size-4" />
        </span>
        <span className="flex min-w-0 flex-col gap-0.5">
          <span className="truncate text-sm font-medium text-foreground">
            {label}
          </span>
          <span className="truncate text-xs text-muted-foreground">
            {t("markdown.externalImageHint", { host: classified.hostLabel })}
          </span>
        </span>
      </span>

      <span className="flex shrink-0 items-center gap-1">
        <MarkdownCopyIconButton
          copied={copied}
          label={copyLabel}
          onClick={() => void copyText(classified.url)}
        />

        <Button
          type="button"
          variant="outline"
          size="xs"
          onClick={() =>
            void openExternalUrl(classified.url).catch((error) => {
              appToast.errorFromUnknown(error, "errors.openDocsFailed");
            })
          }
          className="gap-1 border-border bg-card text-xs text-foreground hover:bg-surface-hover"
        >
          <ExternalLink className="size-3" />
          <span>{t("markdown.openExternalImage")}</span>
        </Button>
      </span>
    </span>
  );
}
