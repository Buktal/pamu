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
  Pencil,
  Save,
  WrapText,
} from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { useHorizontalScrollFade } from "@/components/motion";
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
import { AppSpinner } from "@/components/Spinner";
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
  canEdit: boolean;
  editDisabledReason: string | null;
  isEditing: boolean;
  isDirty: boolean;
  isSaving: boolean;
  hasConflict: boolean;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onEnterEdit: () => void;
  onSave: () => void;
  onCancelEdit: () => void;
  onPreviewInBrowser?: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
}

// Renders quick-edit entry or active Save/Cancel controls in the preview header.
function PreviewEditControls({
  canEdit,
  editDisabledReason,
  isEditing,
  isDirty,
  isSaving,
  hasConflict,
  onEnterEdit,
  onSave,
  onCancelEdit,
}: Pick<
  WorkspaceFilePreviewHeaderProps,
  | "canEdit"
  | "editDisabledReason"
  | "isEditing"
  | "isDirty"
  | "isSaving"
  | "hasConflict"
  | "onEnterEdit"
  | "onSave"
  | "onCancelEdit"
>) {
  const { t } = useTranslation();

  if (isEditing) {
    return (
      <div className="flex shrink-0 items-center gap-1">
        {isDirty ? (
          <StatusBadge
            tone="warning"
            data-testid="file-preview-unsaved-badge"
            className="font-normal"
          >
            {t("files.unsavedBadge")}
          </StatusBadge>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={isSaving}
          data-testid="file-preview-cancel"
          onClick={onCancelEdit}
        >
          <span>
            {isDirty ? t("files.cancelEditAction") : t("files.doneEditAction")}
          </span>
        </Button>
        <Button
          type="button"
          variant={isDirty || hasConflict ? "default" : "outline"}
          size="xs"
          disabled={isSaving || (!isDirty && !hasConflict)}
          data-testid="file-preview-save"
          onClick={onSave}
        >
          {isSaving ? <AppSpinner className="size-3" /> : <Save />}
          <span>
            {isSaving ? t("files.savingAction") : t("files.saveAction")}
          </span>
        </Button>
      </div>
    );
  }

  if (canEdit) {
    return (
      <Button
        type="button"
        variant="outline"
        size="xs"
        data-testid="file-preview-edit"
        onClick={onEnterEdit}
      >
        <Pencil />
        <span>{t("files.editAction")}</span>
      </Button>
    );
  }

  if (!editDisabledReason) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <span className="inline-flex">
            <Button
              type="button"
              variant="outline"
              size="xs"
              disabled
              data-testid="file-preview-edit"
              aria-label={editDisabledReason}
            >
              <Pencil />
              <span>{t("files.editAction")}</span>
            </Button>
          </span>
        }
      />
      <AppTooltipContent side="bottom">
        <span className="text-sm">{editDisabledReason}</span>
      </AppTooltipContent>
    </Tooltip>
  );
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
  const segmentKey = props.segments.join("/");
  const {
    scrollRef: breadcrumbRef,
    fadeLeft,
    fadeRight,
  } = useHorizontalScrollFade({
    deps: [segmentKey],
    scrollToEnd: true,
  });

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
        {!props.isEditing && props.supportsModeToggle && (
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
        {(props.showingCodeView || props.isEditing) && (
          <PreviewAction
            label={t("files.toggleWrap")}
            onClick={props.onToggleWrapLines}
            pressed={props.wrapLines}
          >
            <WrapText />
          </PreviewAction>
        )}
        {!props.isEditing && props.canCopyContent && (
          <PreviewAction
            label={t("files.copyContent")}
            onClick={props.onCopyContent}
          >
            {props.copied ? <Check className="text-success" /> : <Copy />}
          </PreviewAction>
        )}
        <PreviewEditControls
          canEdit={props.canEdit}
          editDisabledReason={props.editDisabledReason}
          isEditing={props.isEditing}
          isDirty={props.isDirty}
          isSaving={props.isSaving}
          hasConflict={props.hasConflict}
          onEnterEdit={props.onEnterEdit}
          onSave={props.onSave}
          onCancelEdit={props.onCancelEdit}
        />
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
