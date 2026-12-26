/**
 * Renders lightweight claimed attachment chips and 48x48 local image thumbnails inside historical UserMessageRow bubbles.
 * Lazily fetches previews for larger images via `getAttachmentPreview` without storing raw binary blobs in SQLite.
 */

import type { TurnAttachmentMeta } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { Image as ImageIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { getAttachmentPreview } from "@/agent/client";
import { Pressable } from "@/components/Button";
import {
  AttachmentDocumentPreviewDialog,
  detectDocumentPreviewKind,
} from "@/components/document-preview";
import { WorkspaceFileIcon } from "@/components/file-icon";
import { ImageLightboxDialog } from "@/components/image-preview";
import {
  formatAttachmentBytes,
  isImageAttachmentMime,
  sortComposerAttachments,
} from "./attachmentModel";

// Bounded in-memory preview cache for historical turns so switching threads avoids redundant IPC reads.
const MAX_PREVIEW_CACHE_ENTRIES = 128;
const previewCache = new LRUCache<string, { url: string | null }>({
  max: MAX_PREVIEW_CACHE_ENTRIES,
});

// Clears cached historical turn image attachment preview URLs.
export function clearTurnAttachmentPreviewCache(): void {
  previewCache.clear();
}

// Renders one historical image thumbnail tile with lazy on-demand preview hydration when needed.
function HistoryImageAttachment({
  threadId,
  attachment,
}: {
  threadId: string;
  attachment: TurnAttachmentMeta;
}) {
  const cacheKey = `${threadId}:${attachment.id}`;
  const [src, setSrc] = useState<string | null>(
    () =>
      attachment.thumbnailDataUrl ?? previewCache.get(cacheKey)?.url ?? null,
  );
  const [lightboxOpen, setLightboxOpen] = useState(false);

  useEffect(() => {
    if (attachment.thumbnailDataUrl) {
      setSrc(attachment.thumbnailDataUrl);
      return;
    }
    if (previewCache.has(cacheKey)) {
      setSrc(previewCache.get(cacheKey)?.url ?? null);
      return;
    }
    let active = true;
    void getAttachmentPreview({ threadId, attachmentId: attachment.id })
      .then((resolved) => {
        previewCache.set(cacheKey, { url: resolved });
        if (active) setSrc(resolved);
      })
      .catch(() => {
        previewCache.set(cacheKey, { url: null });
      });
    return () => {
      active = false;
    };
  }, [attachment.id, attachment.thumbnailDataUrl, cacheKey, threadId]);

  return (
    <>
      <Pressable
        type="button"
        data-testid={`turn-attachment-${attachment.id}`}
        data-attachment-kind="image"
        title={`${attachment.fileName} (${formatAttachmentBytes(attachment.sizeBytes)})`}
        disabled={!src}
        onClick={() => {
          if (src) setLightboxOpen(true);
        }}
        className="size-12 shrink-0 cursor-zoom-in overflow-hidden rounded-lg border border-border-subtle bg-card transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-default"
      >
        {src ? (
          <img
            src={src}
            alt={attachment.fileName}
            className="size-full object-cover"
          />
        ) : (
          <div className="flex size-full items-center justify-center text-muted-foreground">
            <ImageIcon className="size-4" />
          </div>
        )}
      </Pressable>
      <ImageLightboxDialog
        open={lightboxOpen}
        onOpenChange={setLightboxOpen}
        src={src}
        title={attachment.fileName}
      />
    </>
  );
}

// Renders one persisted document attachment chip that opens the read-only document preview modal.
function HistoryDocumentAttachment({
  threadId,
  attachment,
  documentKind,
}: {
  threadId: string;
  attachment: TurnAttachmentMeta;
  documentKind: NonNullable<ReturnType<typeof detectDocumentPreviewKind>>;
}) {
  const [previewOpen, setPreviewOpen] = useState(false);
  return (
    <>
      <Pressable
        type="button"
        data-testid={`turn-attachment-${attachment.id}`}
        data-attachment-kind="file"
        title={`${attachment.fileName} (${formatAttachmentBytes(attachment.sizeBytes)})`}
        onClick={() => setPreviewOpen(true)}
        className="inline-flex h-8 max-w-52 cursor-pointer items-center gap-1.5 rounded-lg border border-border-subtle bg-card px-2.5 text-sm text-foreground transition-colors hover:border-border-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <WorkspaceFileIcon
          name={attachment.fileName}
          kind="file"
          className="size-4 shrink-0"
        />
        <span className="truncate font-medium">{attachment.fileName}</span>
        <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
          {formatAttachmentBytes(attachment.sizeBytes)}
        </span>
      </Pressable>
      <AttachmentDocumentPreviewDialog
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        threadId={threadId}
        attachmentId={attachment.id}
        fileName={attachment.fileName}
        documentKind={documentKind}
        sizeBytes={attachment.sizeBytes}
        targetScopeId={threadId}
      />
    </>
  );
}

interface TurnAttachmentsListProps {
  threadId: string;
  attachments: readonly TurnAttachmentMeta[];
}

// Displays lightweight attachment previews and chips inside a persisted user message bubble.
export function TurnAttachmentsList({
  threadId,
  attachments,
}: TurnAttachmentsListProps) {
  if (attachments.length === 0) return null;
  const sorted = sortComposerAttachments(attachments);

  return (
    <div
      data-testid="turn-attachments-list"
      className="mb-2 flex flex-wrap items-center gap-2"
    >
      {sorted.map((attachment) => {
        if (isImageAttachmentMime(attachment.mimeType)) {
          return (
            <HistoryImageAttachment
              key={attachment.id}
              threadId={threadId}
              attachment={attachment}
            />
          );
        }
        const docKind = detectDocumentPreviewKind(
          attachment.fileName,
          attachment.mimeType,
        );
        if (docKind) {
          return (
            <HistoryDocumentAttachment
              key={attachment.id}
              threadId={threadId}
              attachment={attachment}
              documentKind={docKind}
            />
          );
        }
        return (
          <div
            key={attachment.id}
            data-testid={`turn-attachment-${attachment.id}`}
            data-attachment-kind="file"
            title={`${attachment.fileName} (${formatAttachmentBytes(attachment.sizeBytes)})`}
            className="inline-flex h-8 max-w-52 items-center gap-1.5 rounded-lg border border-border-subtle bg-card px-2.5 text-sm text-foreground"
          >
            <WorkspaceFileIcon
              name={attachment.fileName}
              kind="file"
              className="size-4 shrink-0"
            />
            <span className="truncate font-medium">{attachment.fileName}</span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
              {formatAttachmentBytes(attachment.sizeBytes)}
            </span>
          </div>
        );
      })}
    </div>
  );
}
