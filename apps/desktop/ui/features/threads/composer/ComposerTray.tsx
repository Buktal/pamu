/**
 * Shared composer tray module uniting HomeView and ThreadComposerArea assembly:
 * drop-zone container, drop overlay, attachment strip, optional notice/error rows, Lexical rich-token
 * editor with `/`-command plugin, popover open coordination, active File Explorer `@` reference bridge,
 * and unified responsive bottom toolbar.
 */

import type {
  PermissionMode,
  ProviderCapabilities,
  ProviderLaunchSpec,
} from "@pamu/contracts";
import { cn } from "cn";
import { X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Pressable } from "@/components/Button";
import {
  AttachmentStrip,
  type ComposerAttachmentItem,
  ComposerDropOverlay,
  type ProviderAttachmentWarning,
} from "@/features/threads/composer-attachments";
import type { ProviderInstanceSwitchControl } from "@/features/threads/composer-catalog/ModelPickerSections";
import {
  ComposerEditor,
  type ComposerEditorChange,
  type ComposerEditorHandle,
  type ComposerRichDraftPayload,
} from "@/features/threads/composer-editor/ComposerEditor";
import { SlashCommandNode } from "@/features/threads/composer-editor/SlashCommandNode";
import { SlashCommandPlugin } from "@/features/threads/composer-editor/SlashCommandPlugin";
import type { LocalSlashCommandAction } from "@/features/threads/composer-editor/slashCommandHelpers";
import type { TranslationKey } from "@/i18n";
import { useDraftStore, useWorkbenchSyncStore } from "@/state";
import { ComposerToolbar } from "./ComposerToolbar";

const COMPOSER_TRAY_EXTRA_NODES = [SlashCommandNode] as const;
const EMPTY_ATTACHMENTS: readonly ComposerAttachmentItem[] = [];
const EMPTY_WARNINGS: readonly ProviderAttachmentWarning[] = [];
const NOOP = () => {};

/** Cohesive attachment slice passed from `useComposerAttachments` directly into `ComposerTray`. */
export interface ComposerTrayAttachments {
  dropZoneRef?: RefObject<HTMLDivElement | null>;
  items: readonly ComposerAttachmentItem[];
  scopeError: TranslationKey | null;
  providerWarnings: readonly ProviderAttachmentWarning[];
  isDragOver: boolean;
  readyMetas?: readonly unknown[];
  handlePickAttachments: () => Promise<void> | void;
  handleNativePaste?: (event: ClipboardEvent) => void;
  removeAttachment: (id: string) => void;
  retryAttachment: (id: string) => void;
  dismissError: () => void;
}

export interface ComposerTrayProps {
  editorKey: string;
  editorRef?: RefObject<ComposerEditorHandle | null>;
  workspacePath: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  workspaceAvailable: boolean;
  providerSettings: ProviderLaunchSpec;
  providerCapabilities?: ProviderCapabilities | null;
  allowCompactCommand?: boolean;
  providerLabel: string;
  providerDotClass?: string;
  permissionMode: PermissionMode;
  modelId: string | null;
  reasoningEffort: string | null;
  draft: string;
  richDraft?: ComposerRichDraftPayload | null;
  placeholder: string;
  ariaLabel: string;
  minRows?: 2 | 3;
  editorDisabled?: boolean;
  /** Controls whether the File Explorer `@` reference bridge registers this composer while mounted. */
  referenceInserterEnabled?: boolean;
  plusDisabled?: boolean;
  permissionDisabled?: boolean;
  modelDisabled?: boolean;
  shortcutsEnabled?: boolean;
  attachments?: ComposerTrayAttachments;
  topNotices?: ReactNode;
  errorMessage?: string | null;
  errorTestId?: string;
  errorPaddingClassName?: string;
  onDismissError?: () => void;
  className?: string;
  toolbarClassName?: string;
  extensionsControl?: ReactNode;
  contextControl?: ReactNode;
  trailingExtra?: ReactNode;
  submitControl: ReactNode;
  onDraftChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  onPermissionModeChange: (nextMode: PermissionMode) => void;
  onExecutionSettingsChange: (next: {
    modelId: string | null;
    reasoningEffort: string | null;
  }) => void;
  onOpenProviderSettings?: () => void;
  providerSwitcher?: ProviderInstanceSwitchControl;
  promptHistory?: readonly string[];
}

// Renders the shared interactive composer tray with unified overlay, attachments, Lexical editor, popovers, and toolbar.
export function ComposerTray({
  editorKey,
  editorRef,
  workspacePath,
  workspaceId = null,
  worktreePath = null,
  workspaceAvailable,
  providerSettings,
  providerCapabilities = null,
  allowCompactCommand = false,
  providerLabel,
  providerDotClass,
  permissionMode,
  modelId,
  reasoningEffort,
  draft,
  richDraft = null,
  placeholder,
  ariaLabel,
  minRows = 2,
  editorDisabled = false,
  referenceInserterEnabled = true,
  plusDisabled = false,
  permissionDisabled = false,
  modelDisabled = false,
  shortcutsEnabled = true,
  attachments,
  topNotices,
  errorMessage = null,
  errorTestId,
  errorPaddingClassName = "px-4 py-2",
  onDismissError,
  className,
  toolbarClassName,
  extensionsControl,
  contextControl,
  trailingExtra,
  submitControl,
  onDraftChange,
  onSubmit,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onOpenProviderSettings,
  providerSwitcher,
  promptHistory,
}: ComposerTrayProps) {
  const { t } = useTranslation();
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const [slashPopoverOpen, setSlashPopoverOpen] = useState(false);
  const pendingReferenceInsert = useDraftStore(
    (state) => state.pendingReferenceInsert,
  );
  const pendingComposerTextInsert = useWorkbenchSyncStore(
    (state) => state.pendingComposerTextInsert,
  );

  // Declares this mounted editable composer as active so the File Explorer can queue `@` references.
  useEffect(() => {
    if (!referenceInserterEnabled || editorDisabled || !editorRef) return;
    return useDraftStore.getState().attachComposerReferenceTarget();
  }, [editorDisabled, editorRef, referenceInserterEnabled]);

  // Consumes queued `@` workspace reference inserts from `useDraftStore` into the active Lexical editor.
  useEffect(() => {
    if (
      !pendingReferenceInsert ||
      !referenceInserterEnabled ||
      editorDisabled ||
      !editorRef?.current
    ) {
      return;
    }
    editorRef.current.insertWorkspaceReference(
      pendingReferenceInsert.reference,
    );
    useDraftStore
      .getState()
      .consumePendingReferenceInsert(pendingReferenceInsert.seq);
  }, [
    editorDisabled,
    editorRef,
    pendingReferenceInsert,
    referenceInserterEnabled,
  ]);

  // Consumes queued normalized text inserts (such as quoted terminal selections) from `useWorkbenchSyncStore`.
  useEffect(() => {
    if (
      !pendingComposerTextInsert ||
      !referenceInserterEnabled ||
      editorDisabled ||
      !editorRef?.current
    ) {
      return;
    }
    editorRef.current.insertText(pendingComposerTextInsert.text);
    useWorkbenchSyncStore
      .getState()
      .consumePendingComposerTextInsert(pendingComposerTextInsert.seq);
  }, [
    editorDisabled,
    editorRef,
    pendingComposerTextInsert,
    referenceInserterEnabled,
  ]);

  // Routes zero-side-effect local `/` commands to their corresponding composer popovers.
  const handleExecuteLocalSlashCommand = useCallback(
    (action: LocalSlashCommandAction) => {
      if (action === "model") {
        setModelPickerOpen(true);
      } else if (action === "mode" && !permissionDisabled) {
        setPermissionMenuOpen(true);
      }
    },
    [permissionDisabled],
  );

  const allowEmptySubmit = (attachments?.readyMetas?.length ?? 0) > 0;

  return (
    <div ref={attachments?.dropZoneRef} className={className}>
      <ComposerDropOverlay visible={attachments?.isDragOver ?? false} />

      <AttachmentStrip
        items={attachments?.items ?? EMPTY_ATTACHMENTS}
        scopeError={attachments?.scopeError ?? null}
        providerWarnings={attachments?.providerWarnings ?? EMPTY_WARNINGS}
        providerLabel={providerLabel}
        onRemove={attachments?.removeAttachment ?? NOOP}
        onRetry={attachments?.retryAttachment ?? NOOP}
        onDismissError={attachments?.dismissError ?? NOOP}
      />

      {topNotices}

      {errorMessage && (
        <div
          data-testid={errorTestId}
          className={cn(
            "flex items-start justify-between gap-2 border-b border-border-subtle text-xs text-destructive",
            errorPaddingClassName,
          )}
        >
          <span className="min-w-0 whitespace-pre-wrap break-words">
            {errorMessage}
          </span>
          {onDismissError && (
            <Pressable
              type="button"
              aria-label={t("errors.dismiss")}
              onClick={onDismissError}
              className="shrink-0 rounded-sm p-0.5 text-destructive hover:bg-surface-hover"
            >
              <X className="size-3" />
            </Pressable>
          )}
        </div>
      )}

      <ComposerEditor
        ref={editorRef}
        editorKey={editorKey}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
        value={draft}
        richDraft={richDraft}
        placeholder={placeholder}
        ariaLabel={ariaLabel}
        disabled={editorDisabled}
        allowEmptySubmit={allowEmptySubmit}
        minRows={minRows}
        extraNodes={COMPOSER_TRAY_EXTRA_NODES}
        extraPopoverOpen={slashPopoverOpen}
        extraPlugins={
          <SlashCommandPlugin
            providerSettings={providerSettings}
            providerCapabilities={providerCapabilities}
            allowCompactCommand={allowCompactCommand}
            workspacePath={workspacePath}
            disabled={editorDisabled}
            onOpenChange={setSlashPopoverOpen}
            onExecuteLocalCommand={handleExecuteLocalSlashCommand}
          />
        }
        onChange={onDraftChange}
        onSubmit={onSubmit}
        promptHistory={promptHistory}
        onPasteFiles={attachments?.handleNativePaste}
      />

      <ComposerToolbar
        className={toolbarClassName}
        providerSettings={providerSettings}
        providerCapabilities={providerCapabilities}
        providerLabel={providerLabel}
        providerDotClass={providerDotClass}
        workspacePath={workspacePath}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
        workspaceAvailable={workspaceAvailable}
        permissionMode={permissionMode}
        modelId={modelId}
        reasoningEffort={reasoningEffort}
        plusDisabled={plusDisabled}
        permissionDisabled={permissionDisabled}
        modelDisabled={modelDisabled}
        shortcutsEnabled={shortcutsEnabled}
        permissionMenuOpen={permissionMenuOpen}
        onPermissionMenuOpenChange={setPermissionMenuOpen}
        modelPickerOpen={modelPickerOpen}
        onModelPickerOpenChange={setModelPickerOpen}
        onPickAttachments={() => void attachments?.handlePickAttachments()}
        onInsertMention={() => editorRef?.current?.insertMentionTrigger()}
        onInsertSlash={() => editorRef?.current?.insertSlashTrigger()}
        onPermissionModeChange={onPermissionModeChange}
        onExecutionSettingsChange={onExecutionSettingsChange}
        onOpenProviderSettings={onOpenProviderSettings}
        providerSwitcher={providerSwitcher}
        extensionsControl={extensionsControl}
        contextControl={contextControl}
        trailingExtra={trailingExtra}
        submitControl={submitControl}
      />
    </div>
  );
}
