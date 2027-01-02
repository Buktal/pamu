/**
 * Pure URL-mode MCP elicitation summary and confirm-option classification helpers.
 */

import type { InteractionOption } from "@pamu/contracts";
import { classifyApprovalOptionTone } from "./interactionModel";

export interface UrlElicitationSummary {
  url: string;
  host: string | null;
  origin: string | null;
  message: string | null;
  rawDetail: string;
}

// Extracts parsed host/origin and full multi-line message from a URL elicitation request without truncating lines.
export function summarizeUrlElicitationRequest(
  detail: string,
  url: string,
): UrlElicitationSummary {
  const trimmedUrl = url.trim();
  let host: string | null = null;
  let origin: string | null = null;
  let normalizedHref: string | null = null;
  try {
    const parsed = new URL(trimmedUrl);
    host = parsed.host || null;
    origin = parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
    normalizedHref = parsed.href;
  } catch {
    // Keep host/origin null when an upstream adapter emits a non-standard URL string.
  }

  const rawDetail = detail.trim();
  if (rawDetail.length === 0) {
    return {
      url: trimmedUrl,
      host,
      origin,
      message: null,
      rawDetail,
    };
  }

  const lines = rawDetail.split(/\r?\n/);
  const lastLine = lines[lines.length - 1]?.trim() ?? "";
  if (
    lastLine.length > 0 &&
    (lastLine === trimmedUrl ||
      (normalizedHref !== null && lastLine === normalizedHref))
  ) {
    lines.pop();
  }
  const message = lines.join("\n").trim();

  return {
    url: trimmedUrl,
    host,
    origin,
    message: message.length > 0 ? message : null,
    rawDetail,
  };
}

// Returns whether a URL elicitation option represents the confirmation/accept action.
export function isUrlElicitationConfirmOption(
  option: InteractionOption,
): boolean {
  if (option.kind === "allowOnce" || option.kind === "allowAlways") {
    return true;
  }
  if (option.kind === "denyOnce" || option.kind === "denyAlways") {
    return false;
  }
  return classifyApprovalOptionTone(option) === "approve";
}
