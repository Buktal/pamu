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
  SkillReference,
} from "@pamu/contracts";
import { cn } from "cn";
import { ShieldAlert, X } from "lucide-react";
import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/Button";
import { StatusAlert } from "@/components/StatusAlert";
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
import { useDraftStore } from "@/state";
import { ComposerToolbar } from "./ComposerToolbar";

const COMPOSER_TRAY_EXTRA_NODES = [SlashCommandNode] as const;
const EMPTY_ATTACHMENTS: readonly ComposerAttachmentItem[] = [];
const EMPTY_WARNINGS: readonly ProviderAttachmentWarning[] = [];
const NOOP = () => {};

// Renders a persistent destructive alert whenever `full_access` bypasses approvals and workspace command rules.
function FullAccessWarningBanner({
  permissionMode,
}: {
  permissionMode: PermissionMode;
}) {
  const { t } = useTranslation();
  if (permissionMode !== "full_access") return null;
  return (
    <StatusAlert
      tone="destructive"
      density="compact"
      icon={<ShieldAlert />}
      data-testid="full-access-warning-banner"
      description={t("permission.fullAccessActiveBanner")}
      className="rounded-lg border-destructive/35 px-3 py-1.5"
    />
  );
}

/** Cohesive attachment slice passed from `useComposerAttachments` directly into `ComposerTray`. */
export interface ComposerTrayAttachments {
  dropZoneRef?: RefObject<HTMLDivElement | null>;
  items: readonly ComposerAttachmentItem[];
  scopeError: TranslationKey | null;
  providerWarnings: readonly ProviderAttachmentWarning[];
  isDragOver: boolean;
  readyMetas?: readonly unknown[];
  handlePickAttachments: () => Promise<void> | void;
  handleNativePaste?: (
    event: ClipboardEvent,
    bypassOversizedText?: boolean,
  ) => void;
  removeAttachment: (id: string) => void;
  retryAttachment: (id: string) => void;
  expandAttachmentToText?: (id: string) => void;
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
  submitOnEnter?: boolean;
  /** Controls whether the File Explorer `@` reference bridge registers this composer while mounted. */
  referenceInserterEnabled?: boolean;
  plusDisabled?: boolean;
  permissionDisabled?: boolean;
  modelDisabled?: boolean;
  shortcutsEnabled?: boolean;
  attachments?: ComposerTrayAttachments;
  /** Signals that attached quotes allow submitting with an empty text box. */
  hasQuotes?: boolean;
  topNotices?: ReactNode;
  errorMessage?: string | null;
  errorTestId?: string;
  errorPaddingClassName?: string;
  onDismissError?: () => void;
  className?: string;
  toolbarClassName?: string;
  contextControl?: ReactNode;
  trailingExtra?: ReactNode;
  submitControl: ReactNode;
  onDraftChange: (change: ComposerEditorChange) => void;
  onSubmit: () => void;
  onModEnterSubmit?: () => void;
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
  submitOnEnter = true,
  referenceInserterEnabled = true,
  plusDisabled = false,
  permissionDisabled = false,
  modelDisabled = false,
  shortcutsEnabled = true,
  attachments,
  hasQuotes = false,
  topNotices,
  errorMessage = null,
  errorTestId,
  errorPaddingClassName = "px-4 py-2",
  onDismissError,
  className,
  toolbarClassName,
  contextControl,
  trailingExtra,
  submitControl,
  onDraftChange,
  onSubmit,
  onModEnterSubmit,
  onPermissionModeChange,
  onExecutionSettingsChange,
  onOpenProviderSettings,
  providerSwitcher,
  promptHistory,
}: ComposerTrayProps) {
  const { t } = useTranslation();
  const composerShellRef = useRef<HTMLDivElement | null>(null);
  const dropZoneRef = attachments?.dropZoneRef;
  const setMergedShellRef = useCallback(
    (node: HTMLDivElement | null) => {
      composerShellRef.current = node;
      if (dropZoneRef) {
        dropZoneRef.current = node;
      }
    },
    [dropZoneRef],
  );
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [permissionMenuOpen, setPermissionMenuOpen] = useState(false);
  const [slashPopoverOpen, setSlashPopoverOpen] = useState(false);
  const pendingComposerInserts = useDraftStore(
    (state) => state.pendingComposerInserts,
  );

  // Declares this mounted editable composer as active so File Explorer and terminal actions can queue inserts.
  useEffect(() => {
    if (!referenceInserterEnabled || editorDisabled || !editorRef) return;
    return useDraftStore.getState().attachComposerReferenceTarget();
  }, [editorDisabled, editorRef, referenceInserterEnabled]);

  // Drains queued `@` workspace reference and normalized text inserts in FIFO order into the active Lexical editor.
  useEffect(() => {
    if (
      pendingComposerInserts.length === 0 ||
      !referenceInserterEnabled ||
      editorDisabled ||
      !editorRef?.current
    ) {
      return;
    }
    const editor = editorRef.current;
    const { consumeComposerInsert } = useDraftStore.getState();
    for (const item of pendingComposerInserts) {
      if (item.kind === "reference") {
        editor.insertWorkspaceReference(item.reference);
      } else {
        editor.insertText(item.text);
      }
      consumeComposerInsert(item.seq);
    }
  }, [
    editorDisabled,
    editorRef,
    pendingComposerInserts,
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

  const allowEmptySubmit =
    (attachments?.readyMetas?.length ?? 0) > 0 || hasQuotes;

  return (
    <div ref={setMergedShellRef} className={className}>
      <ComposerDropOverlay visible={attachments?.isDragOver ?? false} />

      <AttachmentStrip
        items={attachments?.items ?? EMPTY_ATTACHMENTS}
        scopeError={attachments?.scopeError ?? null}
        providerWarnings={attachments?.providerWarnings ?? EMPTY_WARNINGS}
        providerLabel={providerLabel}
        onRemove={attachments?.removeAttachment ?? NOOP}
        onRetry={attachments?.retryAttachment ?? NOOP}
        onExpandToText={attachments?.expandAttachmentToText}
        onDismissError={attachments?.dismissError ?? NOOP}
      />

      {topNotices}

      <FullAccessWarningBanner permissionMode={permissionMode} />

      {errorMessage && (
        <StatusAlert
          tone="destructive"
          density="compact"
          flush
          data-testid={errorTestId}
          description={errorMessage}
          className={cn("border-b border-border-subtle", errorPaddingClassName)}
          action={
            onDismissError ? (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={t("errors.dismiss")}
                onClick={onDismissError}
                className="text-destructive-surface-foreground hover:bg-surface-hover"
              >
                <X className="size-3" />
              </Button>
            ) : undefined
          }
        />
      )}

      <ComposerEditor
        ref={editorRef}
        editorKey={editorKey}
        workspaceId={workspaceId}
        worktreePath={worktreePath}
        providerInstanceId={providerSettings.instanceId ?? null}
        activeProvider={providerSettings.provider}
        value={draft}
        richDraft={richDraft}
        placeholder={placeholder}
        ariaLabel={ariaLabel}
        disabled={editorDisabled}
        allowEmptySubmit={allowEmptySubmit}
        submitOnEnter={submitOnEnter}
        minRows={minRows}
        extraNodes={COMPOSER_TRAY_EXTRA_NODES}
        extraPopoverOpen={slashPopoverOpen}
        extraPlugins={
          <SlashCommandPlugin
            providerSettings={providerSettings}
            providerCapabilities={providerCapabilities}
            allowCompactCommand={allowCompactCommand}
            workspacePath={workspacePath}
            workspaceId={workspaceId}
            worktreePath={worktreePath}
            providerInstanceId={providerSettings.instanceId ?? null}
            activeProvider={providerSettings.provider}
            disabled={editorDisabled}
            onOpenChange={setSlashPopoverOpen}
            onExecuteLocalCommand={handleExecuteLocalSlashCommand}
          />
        }
        onChange={onDraftChange}
        onSubmit={onSubmit}
        onModEnterSubmit={onModEnterSubmit}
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
        plusAnchorRef={composerShellRef}
        onPickAttachments={
          attachments
            ? () => void attachments.handlePickAttachments()
            : undefined
        }
        onInsertMention={() => editorRef?.current?.insertMentionTrigger()}
        onInsertSlash={() => editorRef?.current?.insertSlashTrigger()}
        onInsertSkill={() => editorRef?.current?.insertSkillTrigger()}
        onSelectSkill={(skill: SkillReference) =>
          editorRef?.current?.insertSkillMention(skill)
        }
        onPermissionModeChange={onPermissionModeChange}
        onExecutionSettingsChange={onExecutionSettingsChange}
        onOpenProviderSettings={onOpenProviderSettings}
        providerSwitcher={providerSwitcher}
        contextControl={contextControl}
        trailingExtra={trailingExtra}
        submitControl={submitControl}
      />
    </div>
  );
}
