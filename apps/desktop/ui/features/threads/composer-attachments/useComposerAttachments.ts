/**
 * React hook orchestrating attachment picking, unified OS + HTML5 drag-drop routing,
 * clipboard image/file paste, >= 32 KiB oversized text conversion, Shift+Mod+V bypass,
 * inline expand-to-text, and provider inline-limit warnings.
 */

import type { ProviderCapabilities } from "@pamu/contracts";
import {
  type RefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { pickAttachments } from "@/agent/shell";
import {
  type ComposerDropPayload,
  routeComposerDrop,
} from "@/features/threads/composer/composerDropRouter";
import type { ComposerEditorHandle } from "@/features/threads/composer-editor/ComposerEditor";
import i18n from "@/i18n";
import { INLINE_IMAGE_PREVIEW_MAX_BYTES } from "@/lib/format";
import { getDefaultProviderCapabilities } from "@/lib/providerDescriptors";
import { appToast } from "@/state";
import {
  type AnnotatedComposerImagePayload,
  useImageComposerTargetStore,
} from "@/state/imageComposerTargetStore";
import {
  extractClipboardFiles,
  readFileAsBase64,
  useHtmlComposerDropZone,
  useNativeComposerDragDrop,
  useProviderCapabilitiesMap,
} from "./attachmentInputHelpers";
import {
  type ComposerAttachmentItem,
  evaluateAttachmentSubmissionGuard,
  evaluateProviderAttachmentWarnings,
  isImageAttachmentMime,
  MAX_INLINE_EXPAND_TEXT_BYTES,
  shouldConvertPastedTextToAttachment,
  sortComposerAttachments,
  toTurnAttachmentMetas,
  utf8ByteLength,
} from "./attachmentModel";
import { useComposerAttachmentStore } from "./composerAttachmentStore";

const EMPTY_ATTACHMENTS: ComposerAttachmentItem[] = [];

export interface UseComposerAttachmentsOptions {
  scopeKey: string;
  providerId: string;
  capabilities?: ProviderCapabilities | null;
  workspacePath?: string | null;
  workspaceId?: string | null;
  worktreePath?: string | null;
  editorRef?: RefObject<ComposerEditorHandle | null>;
  /** Disables staging new attachments (e.g. while an active turn is streaming). */
  disabled?: boolean;
  /** Overrides whether in-workspace `@` reference drops remain enabled (defaults to `!disabled`). */
  allowWorkspaceDrops?: boolean;
}

// Stages browser File objects (from clipboard paste or HTML5 drag-drop) via base64 inline staging.
async function stageBrowserFilesToScope(
  scopeKey: string,
  files: readonly File[],
  source: "paste" | "drop",
): Promise<void> {
  const { enqueueInlineFile, setScopeError } =
    useComposerAttachmentStore.getState();
  for (const file of files) {
    try {
      const dataBase64 = await readFileAsBase64(file);
      const mimeType = file.type || "application/octet-stream";
      const fallbackName = isImageAttachmentMime(mimeType)
        ? `clipboard-image-${Date.now()}.${mimeType.split("/")[1] ?? "png"}`
        : `clipboard-file-${Date.now()}`;
      const previewUrl =
        isImageAttachmentMime(mimeType) &&
        file.size <= INLINE_IMAGE_PREVIEW_MAX_BYTES
          ? `data:${mimeType};base64,${dataBase64}`
          : null;
      enqueueInlineFile(scopeKey, {
        fileName: file.name || fallbackName,
        mimeType,
        dataBase64,
        sizeBytes: file.size,
        source,
        previewUrl,
      });
    } catch {
      setScopeError(scopeKey, "attachments.pasteReadFailed");
    }
  }
}

// Wires React and native clipboard paste handlers that stage files or convert oversized pasted text.
function useComposerClipboardPaste(
  scopeKey: string,
  disabled: boolean,
  editorRef?: RefObject<ComposerEditorHandle | null>,
) {
  const enqueueOversizedText = useComposerAttachmentStore(
    (state) => state.enqueueOversizedText,
  );

  const processClipboardData = useCallback(
    (clipboard: DataTransfer | null, bypassOversizedText = false): boolean => {
      if (disabled || !clipboard) return false;
      const files = extractClipboardFiles(clipboard);
      if (files.length > 0 && !bypassOversizedText) {
        void stageBrowserFilesToScope(scopeKey, files, "paste");
        return true;
      }
      const plainText = clipboard.getData("text/plain");
      if (!plainText) return false;
      if (bypassOversizedText) {
        if (utf8ByteLength(plainText) <= MAX_INLINE_EXPAND_TEXT_BYTES) {
          if (editorRef?.current) {
            editorRef.current.insertText(plainText);
            return true;
          }
          return false;
        }
        appToast.info(i18n.t("attachments.expandToTextTooLarge"));
        enqueueOversizedText(scopeKey, plainText);
        return true;
      }
      if (shouldConvertPastedTextToAttachment(plainText)) {
        enqueueOversizedText(scopeKey, plainText);
        return true;
      }
      return false;
    },
    [disabled, editorRef, enqueueOversizedText, scopeKey],
  );

  const handlePaste = useCallback(
    (event: React.ClipboardEvent<HTMLElement>) => {
      if (processClipboardData(event.clipboardData, false)) {
        event.preventDefault();
      }
    },
    [processClipboardData],
  );

  const handleNativePaste = useCallback(
    (event: ClipboardEvent, bypassOversizedText = false) => {
      if (processClipboardData(event.clipboardData, bypassOversizedText)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    },
    [processClipboardData],
  );

  return { handlePaste, handleNativePaste };
}

// Connects native OS and HTML5 drag-drop listeners to the shared composer drop router.
function useComposerAttachmentDropZone({
  scopeKey,
  workspacePath,
  workspaceId,
  worktreePath,
  editorRef,
  disabled,
  allowWorkspaceDrops,
}: {
  scopeKey: string;
  workspacePath: string | null;
  workspaceId: string | null;
  worktreePath: string | null;
  editorRef?: RefObject<ComposerEditorHandle | null>;
  disabled: boolean;
  allowWorkspaceDrops?: boolean;
}) {
  const enqueueLocalPaths = useComposerAttachmentStore(
    (state) => state.enqueueLocalPaths,
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const dropZoneRef = useRef<HTMLDivElement | null>(null);
  const effectiveWorkspaceDrops = allowWorkspaceDrops ?? !disabled;
  const dropListenersDisabled = disabled && !effectiveWorkspaceDrops;

  const handleDropPayload = useCallback(
    (payload: ComposerDropPayload) => {
      void routeComposerDrop(payload, {
        workspacePath,
        workspaceId,
        worktreePath,
        allowWorkspaceDrops: effectiveWorkspaceDrops,
        allowAttachmentDrops: !disabled,
        insertWorkspaceReference: editorRef
          ? (reference) =>
              editorRef.current?.insertWorkspaceReference(reference)
          : undefined,
        applyReferenceValidations: editorRef
          ? (validations) =>
              editorRef.current?.applyReferenceValidations(validations) ?? 0
          : undefined,
        enqueueLocalPaths: (paths) =>
          enqueueLocalPaths(scopeKey, paths, "drop"),
        stageBrowserFiles: (files) =>
          stageBrowserFilesToScope(scopeKey, files, "drop"),
      });
    },
    [
      disabled,
      editorRef,
      effectiveWorkspaceDrops,
      enqueueLocalPaths,
      scopeKey,
      workspaceId,
      workspacePath,
      worktreePath,
    ],
  );

  useNativeComposerDragDrop({
    disabled: dropListenersDisabled,
    dropZoneRef,
    onDragOverChange: setIsDragOver,
    onDropPayload: handleDropPayload,
  });

  useHtmlComposerDropZone({
    disabled: dropListenersDisabled,
    workspacePath,
    dropZoneRef,
    onDragOverChange: setIsDragOver,
    onDropPayload: handleDropPayload,
  });

  return { dropZoneRef, isDragOver };
}

// Enqueues an exported lightbox image into `scopeKey`, verifying count growth and zero scope errors.
export function appendImagePayloadToComposerScope(
  scopeKey: string,
  payload: AnnotatedComposerImagePayload,
  editorRef?: RefObject<ComposerEditorHandle | null>,
): boolean {
  const before = useComposerAttachmentStore.getState();
  const beforeCount = (before.scopes[scopeKey] ?? []).length;
  before.enqueueInlineFile(scopeKey, {
    fileName: payload.fileName,
    mimeType: "image/png",
    dataBase64: payload.dataBase64,
    sizeBytes: payload.sizeBytes,
    source: "paste",
    previewUrl: payload.previewUrl,
  });
  const after = useComposerAttachmentStore.getState();
  const afterCount = (after.scopes[scopeKey] ?? []).length;
  // Cleared scope errors are deleted (`undefined`), so check truthiness rather than `!== null`.
  if (afterCount <= beforeCount || after.scopeErrors[scopeKey]) {
    return false;
  }
  editorRef?.current?.focus();
  return true;
}

// Registers the mounted composer attachment scope as the active receiver for lightbox image exports.
function useRegisterImageComposerTarget(
  scopeKey: string,
  disabled: boolean,
  editorRef?: RefObject<ComposerEditorHandle | null>,
): void {
  useEffect(() => {
    return useImageComposerTargetStore.getState().registerReceiver({
      scopeKey,
      disabled,
      append: (payload) =>
        appendImagePayloadToComposerScope(scopeKey, payload, editorRef),
    });
  }, [disabled, editorRef, scopeKey]);
}

// Inserts a ready oversized-text attachment inline into the editor when within the 128 KiB cap.
export function expandOversizedTextAttachmentInScope(
  scopeKey: string,
  id: string,
  editorRef: RefObject<ComposerEditorHandle | null> | undefined,
  removeAttachment: (scopeKey: string, id: string) => void,
): void {
  const target = (
    useComposerAttachmentStore.getState().scopes[scopeKey] ?? []
  ).find((item) => item.id === id);
  if (
    target?.status !== "ready" ||
    target.source !== "oversized_text" ||
    target.retryInput.kind !== "text"
  ) {
    return;
  }
  if (utf8ByteLength(target.retryInput.text) > MAX_INLINE_EXPAND_TEXT_BYTES) {
    appToast.info(i18n.t("attachments.expandToTextTooLarge"));
    return;
  }
  const editor = editorRef?.current;
  if (!editor) {
    return;
  }
  editor.insertText(target.retryInput.text);
  removeAttachment(scopeKey, id);
}

// Coordinates composer attachment inputs (picker, unified drag-drop, paste) and submission readiness.
export function useComposerAttachments({
  scopeKey,
  providerId,
  capabilities: explicitCapabilities = null,
  workspacePath = null,
  workspaceId = null,
  worktreePath = null,
  editorRef,
  disabled = false,
  allowWorkspaceDrops,
}: UseComposerAttachmentsOptions) {
  const rawItems = useComposerAttachmentStore(
    (state) => state.scopes[scopeKey] ?? EMPTY_ATTACHMENTS,
  );
  const scopeError = useComposerAttachmentStore(
    (state) => state.scopeErrors[scopeKey] ?? null,
  );
  const enqueueLocalPaths = useComposerAttachmentStore(
    (state) => state.enqueueLocalPaths,
  );
  const removeAttachment = useComposerAttachmentStore(
    (state) => state.removeAttachment,
  );
  const retryAttachment = useComposerAttachmentStore(
    (state) => state.retryAttachment,
  );
  const clearScope = useComposerAttachmentStore((state) => state.clearScope);
  const setScopeError = useComposerAttachmentStore(
    (state) => state.setScopeError,
  );

  const capabilitiesMap = useProviderCapabilitiesMap();
  useRegisterImageComposerTarget(scopeKey, disabled, editorRef);
  const { dropZoneRef, isDragOver } = useComposerAttachmentDropZone({
    scopeKey,
    workspacePath,
    workspaceId,
    worktreePath,
    editorRef,
    disabled,
    allowWorkspaceDrops,
  });

  const handlePickAttachments = useCallback(async () => {
    if (disabled) return;
    try {
      const selected = await pickAttachments();
      if (selected.length > 0) {
        enqueueLocalPaths(scopeKey, selected, "picker");
      }
    } catch {
      setScopeError(scopeKey, "attachments.pickFailed");
    }
  }, [disabled, enqueueLocalPaths, scopeKey, setScopeError]);

  const { handlePaste, handleNativePaste } = useComposerClipboardPaste(
    scopeKey,
    disabled,
    editorRef,
  );

  const expandAttachmentToText = useCallback(
    (id: string) =>
      expandOversizedTextAttachmentInScope(
        scopeKey,
        id,
        editorRef,
        removeAttachment,
      ),
    [editorRef, removeAttachment, scopeKey],
  );

  const sortedItems = useMemo(
    () => sortComposerAttachments(rawItems),
    [rawItems],
  );
  const guard = useMemo(
    () => evaluateAttachmentSubmissionGuard(rawItems),
    [rawItems],
  );
  const capabilities = useMemo(
    () =>
      explicitCapabilities ??
      capabilitiesMap[providerId] ??
      getDefaultProviderCapabilities(providerId),
    [capabilitiesMap, explicitCapabilities, providerId],
  );
  const providerWarnings = useMemo(
    () => evaluateProviderAttachmentWarnings(rawItems, capabilities),
    [capabilities, rawItems],
  );
  const readyMetas = useMemo(() => toTurnAttachmentMetas(rawItems), [rawItems]);

  return {
    dropZoneRef,
    items: sortedItems,
    hasAttachments: sortedItems.length > 0,
    guard,
    scopeError,
    providerWarnings,
    isDragOver,
    readyMetas,
    handlePickAttachments,
    handlePaste,
    handleNativePaste,
    removeAttachment: useCallback(
      (id: string) => removeAttachment(scopeKey, id),
      [removeAttachment, scopeKey],
    ),
    retryAttachment: useCallback(
      (id: string) => retryAttachment(scopeKey, id),
      [retryAttachment, scopeKey],
    ),
    expandAttachmentToText,
    dismissError: useCallback(
      () => setScopeError(scopeKey, null),
      [scopeKey, setScopeError],
    ),
    clearSubmittedAttachments: useCallback(
      () => clearScope(scopeKey, { cancelRemote: false }),
      [clearScope, scopeKey],
    ),
  };
}
