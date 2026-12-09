/**
 * Calm 40px breadcrumb header and preview/edit action toolbar for `WorkspaceFilePreviewPane`.
 * Hosts the one-click file-tree collapse/expand button, path breadcrumbs, read-only preview actions
 * (Rendered/Source toggle, Edit entry gate, wrap, copy, reveal, open external), and explicit edit
 * actions (Save, Discard, Exit Edit, wrap, reveal, open external).
 */

import type { HostPlatform } from "@pamu/contracts";
import {
  Check,
  ChevronRight,
  Code2,
  Copy,
  ExternalLink,
  Eye,
  FolderOpen,
  Pencil,
  RotateCcw,
  Save,
  WrapText,
} from "lucide-react";
import { Fragment } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { StatusBadge } from "@/components/StatusBadge";
import { Spinner } from "@/components/ui/spinner";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatShortcutKeys, getShortcutSpec } from "@/lib/shortcuts";
import { cn } from "@/lib/utils";
import type { FileTabMode } from "../file-editor/fileEditorModel";
import { FileTreeToggleButton } from "../file-tree/FileTreeToggleButton";
import type { PreviewViewMode } from "./filePreviewModel";

const SAVE_FILE_SHORTCUT = getShortcutSpec("save-file");

export interface WorkspaceFilePreviewHeaderProps {
  fileName: string;
  segments: readonly string[];
  fileTreeCollapsed: boolean;
  onToggleFileTree: () => void;
  mode: FileTabMode;
  canEdit: boolean;
  overEditLimitReadOnly: boolean;
  dirty: boolean;
  saving: boolean;
  highLineMode: boolean;
  supportsModeToggle: boolean;
  viewMode: PreviewViewMode;
  showingCodeView: boolean;
  wrapLines: boolean;
  canCopyContent: boolean;
  copied: boolean;
  platform: HostPlatform;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onEnterEdit: () => void;
  onSave: () => void;
  onDiscard: () => void;
  onExitEdit: () => void;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
}

// Renders the file icon, POSIX path breadcrumbs, and read-only status badges.
function FileBreadcrumbStrip({
  fileName,
  segments,
  highLineMode,
  overEditLimitReadOnly,
  isEditing,
}: {
  fileName: string;
  segments: readonly string[];
  highLineMode: boolean;
  overEditLimitReadOnly: boolean;
  isEditing: boolean;
}) {
  const { t } = useTranslation();

  return (
    <>
      <WorkspaceFileIcon
        name={fileName}
        kind="file"
        className="size-3.5 shrink-0"
      />
      <nav
        aria-label={t("files.breadcrumbLabel")}
        className="flex min-w-0 items-center gap-1 whitespace-nowrap"
      >
        {segments.map((segment, index) => {
          const isLeaf = index === segments.length - 1;
          const cumulativeKey = segments.slice(0, index + 1).join("/");
          return (
            <Fragment key={cumulativeKey}>
              {index > 0 && (
                <ChevronRight className="size-3 shrink-0 text-subtle-foreground" />
              )}
              <span
                className={cn(
                  "font-mono text-ui-sm",
                  isLeaf
                    ? "font-medium text-foreground"
                    : "text-muted-foreground",
                )}
              >
                {segment}
              </span>
            </Fragment>
          );
        })}
      </nav>

      {highLineMode && !isEditing && (
        <StatusBadge tone="neutral" className="ml-1.5 shrink-0 font-normal">
          {t("files.plainTextHighLineBadge")}
        </StatusBadge>
      )}

      {overEditLimitReadOnly && !isEditing && (
        <StatusBadge
          tone="neutral"
          data-testid="workspace-file-over-edit-limit-badge"
          className="ml-1.5 shrink-0 font-normal"
        >
          {t("files.readOnlyOverEditLimitBadge")}
        </StatusBadge>
      )}
    </>
  );
}

// Renders explicit Save, Discard, and Exit Edit actions for edit mode.
function EditModeToolbarActions({
  dirty,
  saving,
  saveShortcutLabel,
  onSave,
  onDiscard,
  onExitEdit,
}: {
  dirty: boolean;
  saving: boolean;
  saveShortcutLabel: string;
  onSave: () => void;
  onDiscard: () => void;
  onExitEdit: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant={dirty ? "default" : "outline"}
              size="xs"
              data-testid="workspace-file-save-button"
              disabled={!dirty || saving}
              onClick={onSave}
            />
          }
        >
          {saving ? <Spinner /> : <Save />}
          <span>
            {saving ? t("files.savingAction") : t("files.saveAction")}
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">
            {t("files.saveAction")} ({saveShortcutLabel})
          </span>
        </TooltipContent>
      </Tooltip>

      <Button
        type="button"
        variant="ghost"
        size="xs"
        data-testid="workspace-file-discard-button"
        disabled={!dirty || saving}
        onClick={onDiscard}
        className="text-muted-foreground"
      >
        <RotateCcw />
        <span>{t("files.discardAction")}</span>
      </Button>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="workspace-file-exit-edit-button"
              disabled={dirty || saving}
              onClick={onExitEdit}
              className="text-muted-foreground"
            />
          }
        >
          <Eye />
          <span>{t("files.exitEditAction")}</span>
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">
            {dirty ? t("files.exitEditDirtyHint") : t("files.exitEditAction")}
          </span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// Renders Rendered/Source toggle and Edit entry gate for preview mode.
function PreviewModeToolbarActions({
  supportsModeToggle,
  viewMode,
  canEdit,
  onViewModeChange,
  onEnterEdit,
}: {
  supportsModeToggle: boolean;
  viewMode: PreviewViewMode;
  canEdit: boolean;
  onViewModeChange: (mode: PreviewViewMode) => void;
  onEnterEdit: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {supportsModeToggle && (
        <ToggleGroup
          value={[viewMode]}
          onValueChange={(next) => {
            const chosen = next[0];
            if (chosen === "rendered" || chosen === "source") {
              onViewModeChange(chosen);
            }
          }}
          spacing={0}
          className="rounded-md border border-border-subtle bg-surface p-0.5"
        >
          <ToggleGroupItem
            value="rendered"
            aria-label={t("files.modeRendered")}
            className={cn(
              "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              viewMode === "rendered" && "bg-selected text-foreground",
            )}
          >
            <Eye className="size-3" />
            <span>{t("files.modeRendered")}</span>
          </ToggleGroupItem>
          <ToggleGroupItem
            value="source"
            aria-label={t("files.modeSource")}
            className={cn(
              "h-6 gap-1 rounded-sm px-2 text-ui-xs font-medium text-muted-foreground hover:text-foreground",
              viewMode === "source" && "bg-selected text-foreground",
            )}
          >
            <Code2 className="size-3" />
            <span>{t("files.modeSource")}</span>
          </ToggleGroupItem>
        </ToggleGroup>
      )}

      {canEdit && (
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-testid="workspace-file-edit-button"
          onClick={onEnterEdit}
        >
          <Pencil />
          <span>{t("files.editAction")}</span>
        </Button>
      )}
    </>
  );
}

// Renders utility icon controls shared across preview and edit modes (wrap, copy, reveal, open external).
function UtilityIconActions({
  isEditing,
  showingCodeView,
  wrapLines,
  canCopyContent,
  copied,
  onToggleWrapLines,
  onCopyContent,
  onRevealInFileManager,
  onOpenExternal,
}: {
  isEditing: boolean;
  showingCodeView: boolean;
  wrapLines: boolean;
  canCopyContent: boolean;
  copied: boolean;
  onToggleWrapLines: () => void;
  onCopyContent: () => void;
  onRevealInFileManager: () => void;
  onOpenExternal: () => void;
}) {
  const { t } = useTranslation();

  return (
    <>
      {(isEditing || showingCodeView) && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.toggleWrap")}
                aria-pressed={wrapLines}
                onClick={onToggleWrapLines}
                className={cn(
                  "text-muted-foreground",
                  wrapLines && "bg-selected text-foreground",
                )}
              />
            }
          >
            <WrapText />
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("files.toggleWrap")}</span>
          </TooltipContent>
        </Tooltip>
      )}

      {!isEditing && canCopyContent && (
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("files.copyContent")}
                onClick={onCopyContent}
                className="text-muted-foreground"
              />
            }
          >
            {copied ? <Check className="text-success" /> : <Copy />}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <span className="text-ui-sm">{t("files.copyContent")}</span>
          </TooltipContent>
        </Tooltip>
      )}

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("files.revealInFileManager")}
              onClick={onRevealInFileManager}
              className="text-muted-foreground"
            />
          }
        >
          <FolderOpen />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{t("files.revealInFileManager")}</span>
        </TooltipContent>
      </Tooltip>

      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label={t("files.openExternal")}
              onClick={onOpenExternal}
              className="text-muted-foreground"
            />
          }
        >
          <ExternalLink />
        </TooltipTrigger>
        <TooltipContent side="bottom">
          <span className="text-ui-sm">{t("files.openExternal")}</span>
        </TooltipContent>
      </Tooltip>
    </>
  );
}

// Renders the calm 40px preview/editor header bar with tree toggle, breadcrumbs, and mode-aware actions.
export function WorkspaceFilePreviewHeader(
  props: WorkspaceFilePreviewHeaderProps,
) {
  const isEditing = props.mode === "edit";
  const saveShortcutLabel = formatShortcutKeys(
    SAVE_FILE_SHORTCUT,
    props.platform,
  ).join("+");

  return (
    <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-border-subtle px-2.5">
      <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-1">
        <FileTreeToggleButton
          collapsed={props.fileTreeCollapsed}
          onToggle={props.onToggleFileTree}
        />
        <FileBreadcrumbStrip
          fileName={props.fileName}
          segments={props.segments}
          highLineMode={props.highLineMode}
          overEditLimitReadOnly={props.overEditLimitReadOnly}
          isEditing={isEditing}
        />
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isEditing ? (
          <EditModeToolbarActions
            dirty={props.dirty}
            saving={props.saving}
            saveShortcutLabel={saveShortcutLabel}
            onSave={props.onSave}
            onDiscard={props.onDiscard}
            onExitEdit={props.onExitEdit}
          />
        ) : (
          <PreviewModeToolbarActions
            supportsModeToggle={props.supportsModeToggle}
            viewMode={props.viewMode}
            canEdit={props.canEdit}
            onViewModeChange={props.onViewModeChange}
            onEnterEdit={props.onEnterEdit}
          />
        )}
        <UtilityIconActions
          isEditing={isEditing}
          showingCodeView={props.showingCodeView}
          wrapLines={props.wrapLines}
          canCopyContent={props.canCopyContent}
          copied={props.copied}
          onToggleWrapLines={props.onToggleWrapLines}
          onCopyContent={props.onCopyContent}
          onRevealInFileManager={props.onRevealInFileManager}
          onOpenExternal={props.onOpenExternal}
        />
      </div>
    </header>
  );
}
