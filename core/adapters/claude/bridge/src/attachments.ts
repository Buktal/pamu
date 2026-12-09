/**
 * Formats Claude SDK user message content blocks for claimed turn attachments.
 * Appends claimed file paths cleanly after prompt text (preserving leading `/command` prefixes),
 * inlines supported raster images, and inlines PDF documents within the 28 MiB / 100-page session budget.
 *
 * Authoritative source for `CLAUDE_MAX_INLINE_BYTES` (`28 * 1024 * 1024`) and inline capability limits:
 * `core/adapters/claude/src/lib.rs` (`ProviderCapabilities::max_inline_attachment_bytes` / `max_inline_total_bytes`).
 */
import { readFile } from "node:fs/promises";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { TurnAttachmentMeta, TurnInput } from "@pamu/contracts";

export const CLAUDE_MAX_INLINE_BYTES = 28 * 1024 * 1024;
export const CLAUDE_MAX_SESSION_PDF_BYTES = 28 * 1024 * 1024;
export const CLAUDE_MAX_SESSION_PDF_PAGES = 100;

export interface ClaudePdfSessionBudget {
  usedBytes: number;
  usedPages: number;
}

type ClaudeInlineImageMime =
  | "image/png"
  | "image/jpeg"
  | "image/gif"
  | "image/webp";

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

// Estimates the page count of a raw PDF buffer using `/Type /Page` and `/Count N` markers.
export function estimatePdfPageCount(bytes: Buffer): number {
  const latin1 = bytes.toString("latin1");
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  const explicitPages = pageMatches ? pageMatches.length : 0;

  let maxCatalogCount = 0;
  const countRegex = /\/Count\s+(\d+)/g;
  for (const match of latin1.matchAll(countRegex)) {
    const parsed = Number.parseInt(match[1] ?? "0", 10);
    if (Number.isFinite(parsed) && parsed > maxCatalogCount) {
      maxCatalogCount = parsed;
    }
  }

  const best = Math.max(explicitPages, maxCatalogCount);
  if (best > 0) return best;
  return latin1.startsWith("%PDF-") ? 1 : 0;
}

// Appends claimed attachment file paths cleanly after `prompt` without altering leading `/command` tokens.
function appendAttachmentPaths(
  prompt: string,
  attachments: readonly TurnAttachmentMeta[],
  inlinedIds: ReadonlySet<string>,
): string {
  if (attachments.length === 0) return prompt;
  const lines: string[] = ["Attached files:"];
  for (const attachment of attachments) {
    if (!attachment.claimedPath) continue;
    const suffix = inlinedIds.has(attachment.id) ? "" : " (path reference)";
    lines.push(
      `- ${attachment.fileName} (${attachment.mimeType}, ${attachment.sizeBytes} bytes): ${attachment.claimedPath}${suffix}`,
    );
  }
  if (lines.length === 1) return prompt;
  const block = lines.join("\n");
  return prompt.trim().length === 0 ? block : `${prompt}\n\n${block}`;
}

// Builds `SDKUserMessage["message"]["content"]` combining text paths, inline images, and budgeted inline PDFs.
export async function buildClaudeUserContent(
  input: TurnInput,
  pdfBudget: ClaudePdfSessionBudget,
): Promise<SDKUserMessage["message"]["content"]> {
  if (input.attachments.length === 0) {
    return input.prompt;
  }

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
        const bytes = await readFile(claimedPath);
        if (bytes.length > 0 && bytes.length <= remainingTurnInlineBytes) {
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
          const bytes = await readFile(claimedPath);
          const pages = estimatePdfPageCount(bytes);
          const remainingPages =
            CLAUDE_MAX_SESSION_PDF_PAGES - pdfBudget.usedPages;
          if (
            bytes.length > 0 &&
            bytes.length <= remainingPdfBytes &&
            pages > 0 &&
            pages <= remainingPages
          ) {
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

  const promptText = appendAttachmentPaths(
    input.prompt,
    input.attachments,
    inlinedIds,
  );
  if (mediaBlocks.length === 0) {
    return promptText;
  }
  return [{ type: "text", text: promptText }, ...mediaBlocks];
}
