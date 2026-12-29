/**
 * Compact breadcrumb header for read-only file preview, display mode, and external path actions.
 */

import { cn } from "cn";
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  Globe,
  WrapText,
} from "lucide-react";
import { Fragment, type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import {
  OpenSplitButton,
  type OpenSplitButtonMenuItem,
} from "@/components/open-split-button";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
import { resolveRevealInFileManagerKey } from "@/lib/executionRoot";
import { useSettingsStore } from "@/state";
import type { PreviewViewMode } from "./filePreviewModel";

export interface WorkspaceFilePreviewHeaderProps {
  fileName: string;
  segments: readonly string[];
  highLineMode: boolean;
  supportsModeToggle: boolean;
  viewMode: PreviewViewMode;
  showingCodeView: boolean;
  wrapLines: boolean;
  canCopyContent: boolean;
  copied: boolean;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onPreviewInBrowser?: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
}

// Renders one labeled tooltip action using the shared button composition.
function PreviewAction({
  label,
  children,
  onClick,
  pressed,
}: {
  label: string;
  children: ReactNode;
  onClick: () => void;
  pressed?: boolean;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            aria-pressed={pressed}
            onClick={onClick}
            className={cn(
              "text-muted-foreground",
              pressed && "bg-selected text-foreground",
            )}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <AppTooltipContent side="bottom">
        <span className="text-sm">{label}</span>
      </AppTooltipContent>
    </Tooltip>
  );
}

// Renders breadcrumbs and read-only display controls in the preview header.
export function WorkspaceFilePreviewHeader(
  props: WorkspaceFilePreviewHeaderProps,
) {
  const { t } = useTranslation();
  const platform = useSettingsStore((state) => state.hostInfo.platform);
  const breadcrumbRef = useRef<HTMLDivElement | null>(null);
  const [fadeLeft, setFadeLeft] = useState(false);
  const [fadeRight, setFadeRight] = useState(false);
  const segmentKey = props.segments.join("/");

  // Keeps the active file segment scrolled into view and updates edge fades on overflow.
  useEffect(() => {
    void segmentKey;
    const el = breadcrumbRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
    const update = () => {
      setFadeLeft(el.scrollLeft > 2);
      setFadeRight(el.scrollWidth - el.clientWidth - el.scrollLeft > 2);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    observer?.observe(el);
    return () => {
      el.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [segmentKey]);

  return (
    <header className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
      <div
        ref={breadcrumbRef}
        data-fade-left={String(fadeLeft)}
        data-fade-right={String(fadeRight)}
        className="pamu-scrollbar-hidden pamu-scroll-fade-x flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5"
      >
        <WorkspaceFileIcon
          name={props.fileName}
          kind="file"
          className="size-3.5 shrink-0"
        />
        <nav
          aria-label={t("files.breadcrumbLabel")}
          className="flex min-w-0 items-center gap-1 whitespace-nowrap"
        >
          {props.segments.map((segment, index) => (
            <Fragment key={props.segments.slice(0, index + 1).join("/")}>
              {index > 0 && (
                <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
              )}
              <span
                className={cn(
                  "font-mono text-sm",
                  index === props.segments.length - 1
                    ? "font-medium text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {segment}
              </span>
            </Fragment>
          ))}
        </nav>
        {props.highLineMode && (
          <Tooltip>
            <TooltipTrigger
              render={
                <span className="ml-1.5 shrink-0">
                  <StatusBadge tone="neutral" className="font-normal">
                    {t("files.plainTextHighLineBadge")}
                  </StatusBadge>
                </span>
              }
            />
            <AppTooltipContent side="bottom">
              <span className="text-sm">
                {t("files.plainTextHighLineTooltip")}
              </span>
            </AppTooltipContent>
          </Tooltip>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {props.supportsModeToggle && (
          <SegmentedControl
            value={props.viewMode}
            onValueChange={props.onViewModeChange}
            ariaLabel={t("files.previewAriaLabel", { path: props.fileName })}
            size="xs"
            options={[
              {
                value: "rendered",
                label: t("files.modeRendered"),
                icon: <Eye />,
              },
              {
                value: "source",
                label: t("files.modeSource"),
                icon: <Code2 />,
              },
            ]}
          />
        )}
        {props.showingCodeView && (
          <PreviewAction
            label={t("files.toggleWrap")}
            onClick={props.onToggleWrapLines}
            pressed={props.wrapLines}
          >
            <WrapText />
          </PreviewAction>
        )}
        {props.canCopyContent && (
          <PreviewAction
            label={t("files.copyContent")}
            onClick={props.onCopyContent}
          >
            {props.copied ? <Check className="text-success" /> : <Copy />}
          </PreviewAction>
        )}
        <OpenSplitButton
          label={t("previewCards.openAction")}
          size="xs"
          primaryAction={props.onPreviewInBrowser ?? props.onOpenExternal}
          menuTriggerAriaLabel={t("previewCards.moreOpenOptions")}
          testId="file-preview-open-menu"
          items={[
            ...(props.onPreviewInBrowser
              ? [
                  {
                    id: "preview-html",
                    label: t("markdown.previewHtmlInBrowser"),
                    icon: <Globe />,
                    onSelect: props.onPreviewInBrowser,
                  } satisfies OpenSplitButtonMenuItem,
                ]
              : []),
            {
              id: "open-external",
              label: t("files.openExternal"),
              icon: <ExternalLink />,
              onSelect: props.onOpenExternal,
            },
            {
              id: "reveal",
              label: t(resolveRevealInFileManagerKey(platform)),
              icon: <FolderOpen />,
              onSelect: props.onRevealInFileManager,
            },
          ]}
        />
      </div>
    </header>
  );
}
