/**
 * Renders lightweight claimed attachment chips and 48x48 local image thumbnails inside historical UserMessageRow bubbles.
 * Lazily fetches previews for larger images via `getAttachmentPreview` without storing raw binary blobs in SQLite.
 */

import type { TurnAttachmentMeta } from "@pamu/contracts";
import { LRUCache } from "lru-cache";
import { FileText, Image as ImageIcon, Paperclip } from "lucide-react";
import { useEffect, useState } from "react";
import { getAttachmentPreview } from "@/agent/client";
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
    <div
      data-testid={`turn-attachment-${attachment.id}`}
      data-attachment-kind="image"
      title={`${attachment.fileName} (${formatAttachmentBytes(attachment.sizeBytes)})`}
      className="size-12 shrink-0 overflow-hidden rounded-lg border border-border-subtle bg-card"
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
    </div>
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
      {sorted.map((attachment) =>
        isImageAttachmentMime(attachment.mimeType) ? (
          <HistoryImageAttachment
            key={attachment.id}
            threadId={threadId}
            attachment={attachment}
          />
        ) : (
          <div
            key={attachment.id}
            data-testid={`turn-attachment-${attachment.id}`}
            data-attachment-kind="file"
            title={`${attachment.fileName} (${formatAttachmentBytes(attachment.sizeBytes)})`}
            className="inline-flex h-8 max-w-52 items-center gap-1.5 rounded-lg border border-border-subtle bg-card px-2.5 text-xs text-foreground"
          >
            {attachment.mimeType === "text/plain" ||
            attachment.mimeType === "text/markdown" ||
            attachment.mimeType === "application/pdf" ? (
              <FileText className="size-3.5 shrink-0 text-muted-foreground" />
            ) : (
              <Paperclip className="size-3.5 shrink-0 text-muted-foreground" />
            )}
            <span className="truncate font-medium">{attachment.fileName}</span>
            <span className="shrink-0 font-mono text-muted-foreground">
              {formatAttachmentBytes(attachment.sizeBytes)}
            </span>
          </div>
        ),
      )}
    </div>
  );
}
