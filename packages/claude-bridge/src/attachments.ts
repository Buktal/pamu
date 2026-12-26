/**
 * Formats Claude SDK user message content blocks for claimed turn attachments.
 * Appends claimed file paths cleanly after prompt text (preserving leading `/command` prefixes),
 * inlines supported raster images, and inlines PDF documents within the 28 MiB / 100-page session budget.
 *
 * Authoritative source for `CLAUDE_MAX_INLINE_BYTES` (`28 * 1024 * 1024`) and inline capability limits:
 * `core/adapters/claude/src/lib.rs` (`ProviderCapabilities::max_inline_attachment_bytes` / `max_inline_total_bytes`).
 */
import { open } from "node:fs/promises";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TurnAttachmentMeta, TurnInput } from "@pamu/contracts";
import { PDFDocument } from "pdf-lib";
import { planClaudeSkillDispatch } from "./skillDispatch";

export const CLAUDE_MAX_INLINE_BYTES = 28 * 1024 * 1024;
export const CLAUDE_MAX_SESSION_PDF_BYTES = 28 * 1024 * 1024;
export const CLAUDE_MAX_SESSION_PDF_PAGES = 100;

export interface ClaudePdfSessionBudget {
  usedBytes: number;
  usedPages: number;
}

type ClaudeInlineImageMime =
  "image/png" | "image/jpeg" | "image/gif" | "image/webp";

type UserContentBlock = Exclude<
  SDKUserMessage["message"]["content"],
  string
>[number];

// Checks whether a MIME string matches one of Anthropic's natively inlineable raster image types.
function isClaudeInlineImageMime(mime: string): mime is ClaudeInlineImageMime {
  return (
    mime === "image/png" ||
    mime === "image/jpeg" ||
    mime === "image/gif" ||
    mime === "image/webp"
  );
}

// Counts PDF pages accurately (including PDF 1.5+ compressed object streams) via `pdf-lib`.
export async function countPdfPages(bytes: Buffer): Promise<number> {
  if (bytes.length === 0) return 0;
  try {
    const document = await PDFDocument.load(bytes, {
      ignoreEncryption: true,
      updateMetadata: false,
    });
    return document.getPageCount();
  } catch {
    return 0;
  }
}

// Formats claimed attachment file paths into a standalone block, or `null` when none are claimed.
function formatAttachmentPathsBlock(
  attachments: readonly TurnAttachmentMeta[],
  inlinedIds: ReadonlySet<string>,
): string | null {
  if (attachments.length === 0) return null;
  const lines: string[] = ["Attached files:"];
  for (const attachment of attachments) {
    if (!attachment.claimedPath) continue;
    const suffix = inlinedIds.has(attachment.id) ? "" : " (path reference)";
    lines.push(
      `- ${attachment.fileName} (${attachment.mimeType}, ${attachment.sizeBytes} bytes): ${attachment.claimedPath}${suffix}`,
    );
  }
  return lines.length > 1 ? lines.join("\n") : null;
}

// Opens one file handle, checks `isFile()`, and reads at most `maxBytes + 1` bytes to prevent TOCTOU and OOM.
export async function readBoundedRegularFile(
  filePath: string,
  maxBytes: number,
): Promise<
  { ok: true; bytes: Buffer } | { ok: false; reason: "not_file" | "too_large" }
> {
  const handle = await open(filePath, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: "not_file" };
    if (info.size > maxBytes) return { ok: false, reason: "too_large" };
    const chunks: Buffer[] = [];
    let total = 0;
    const scratch = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    while (total <= maxBytes) {
      const want = Math.min(scratch.length, maxBytes + 1 - total);
      const { bytesRead } = await handle.read(scratch, 0, want, null);
      if (bytesRead === 0) break;
      chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      total += bytesRead;
    }
    if (total > maxBytes) return { ok: false, reason: "too_large" };
    return { ok: true, bytes: Buffer.concat(chunks, total) };
  } finally {
    await handle.close();
  }
}

// Reads a regular file only when its size is within `(0, limit]`.
async function readBoundedAttachment(
  filePath: string,
  limit: number,
): Promise<Buffer | null> {
  const result = await readBoundedRegularFile(filePath, limit);
  return result.ok && result.bytes.length > 0 ? result.bytes : null;
}

// Builds `SDKUserMessage["message"]["content"]` placing media before text blocks so final `/skill` expansion works.
export async function buildClaudeUserContent(
  input: TurnInput,
  pdfBudget: ClaudePdfSessionBudget,
): Promise<SDKUserMessage["message"]["content"]> {
  const inlinedIds = new Set<string>();
  const mediaBlocks: UserContentBlock[] = [];
  let remainingTurnInlineBytes = CLAUDE_MAX_INLINE_BYTES;

  for (const attachment of input.attachments) {
    const claimedPath = attachment.claimedPath;
    if (!claimedPath) continue;

    if (
      isClaudeInlineImageMime(attachment.mimeType) &&
      attachment.sizeBytes <= remainingTurnInlineBytes
    ) {
      try {
        const bytes = await readBoundedAttachment(
          claimedPath,
          remainingTurnInlineBytes,
        );
        if (bytes) {
          remainingTurnInlineBytes -= bytes.length;
          inlinedIds.add(attachment.id);
          mediaBlocks.push({
            type: "image",
            source: {
              type: "base64",
              media_type: attachment.mimeType,
              data: bytes.toString("base64"),
            },
          });
        }
      } catch {
        // Fall back cleanly to path reference when reading the claimed file fails.
      }
      continue;
    }

    if (attachment.mimeType === "application/pdf") {
      const remainingPdfBytes = Math.min(
        remainingTurnInlineBytes,
        CLAUDE_MAX_SESSION_PDF_BYTES - pdfBudget.usedBytes,
      );
      if (attachment.sizeBytes <= remainingPdfBytes) {
        try {
          const bytes = await readBoundedAttachment(
            claimedPath,
            remainingPdfBytes,
          );
          const pages = bytes ? await countPdfPages(bytes) : 0;
          const remainingPages =
            CLAUDE_MAX_SESSION_PDF_PAGES - pdfBudget.usedPages;
          if (bytes && pages > 0 && pages <= remainingPages) {
            remainingTurnInlineBytes -= bytes.length;
            pdfBudget.usedBytes += bytes.length;
            pdfBudget.usedPages += pages;
            inlinedIds.add(attachment.id);
            mediaBlocks.push({
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: bytes.toString("base64"),
              },
            });
          }
        } catch {
          // Degrade to path-only reference when reading or budgeting the PDF fails.
        }
      }
    }
  }

  // Compile skill blocks before attaching filenames so `$skill` tokens in paths cannot split dispatch.
  const skillSegments = planClaudeSkillDispatch(
    input.prompt,
    input.skills,
  ).filter((segment) => segment.length > 0);
  const attachmentBlock = formatAttachmentPathsBlock(
    input.attachments,
    inlinedIds,
  );
  const textSegments: string[] = [];
  const handoff = input.handoffContext?.trim();
  if (handoff) {
    textSegments.push(handoff);
  }
  if (!attachmentBlock) {
    textSegments.push(...skillSegments);
  } else if (skillSegments.length === 0) {
    textSegments.push(attachmentBlock);
  } else if (skillSegments.length === 1) {
    const only = skillSegments[0] ?? "";
    if (input.skills.length > 0 && only.startsWith("/")) {
      textSegments.push(attachmentBlock, only);
    } else {
      textSegments.push(`${only}\n\n${attachmentBlock}`);
    }
  } else {
    const lastIdx = skillSegments.length - 1;
    const leading = skillSegments[lastIdx - 1] ?? "";
    textSegments.push(...skillSegments.slice(0, lastIdx - 1));
    textSegments.push(`${leading}\n\n${attachmentBlock}`);
    textSegments.push(skillSegments[lastIdx] ?? "");
  }
  if (mediaBlocks.length === 0 && textSegments.length === 0) {
    return "";
  }
  if (mediaBlocks.length === 0 && textSegments.length === 1) {
    return textSegments[0] ?? "";
  }
  const textBlocks: UserContentBlock[] = textSegments.map((text) => ({
    type: "text",
    text,
  }));
  return [...mediaBlocks, ...textBlocks];
}
