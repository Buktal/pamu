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
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import {
  AppTooltipContent,
  Tooltip,
  TooltipTrigger,
} from "@/components/Overlays";
import { SegmentedControl } from "@/components/SegmentedControl";
import { StatusBadge } from "@/components/StatusBadge";
import { FileTreeToggleButton } from "@/features/workspace/file-tree/FileTreeToggleButton";
import type { PreviewViewMode } from "./filePreviewModel";

export interface WorkspaceFilePreviewHeaderProps {
  fileName: string;
  segments: readonly string[];
  fileTreeCollapsed: boolean;
  onToggleFileTree: () => void;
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
  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
      <div className="pamu-scrollbar-hidden flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1">
        <FileTreeToggleButton
          collapsed={props.fileTreeCollapsed}
          onToggle={props.onToggleFileTree}
        />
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
          <StatusBadge tone="neutral" className="ml-1.5 shrink-0 font-normal">
            {t("files.plainTextHighLineBadge")}
          </StatusBadge>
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
        {props.onPreviewInBrowser && (
          <PreviewAction
            label={t("markdown.previewHtmlInBrowser")}
            onClick={props.onPreviewInBrowser}
          >
            <Globe />
          </PreviewAction>
        )}
        <PreviewAction
          label={t("files.revealInFileManager")}
          onClick={props.onRevealInFileManager}
        >
          <FolderOpen />
        </PreviewAction>
        <PreviewAction
          label={t("files.openExternal")}
          onClick={props.onOpenExternal}
        >
          <ExternalLink />
        </PreviewAction>
      </div>
    </header>
  );
}
