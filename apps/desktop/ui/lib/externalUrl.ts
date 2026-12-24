/**
 * Shared external URL allowlist validator mirroring apps/desktop/src-tauri/src/commands/shell/system_ops.rs.
 * Permits only well-formed http:, https:, and mailto: URLs without control characters.
 */

export type AllowedExternalProtocol = "http:" | "https:" | "mailto:";

export type ClassifiedExternalUrl =
  | {
      kind: "allowed";
      url: string;
      protocol: AllowedExternalProtocol;
      hostLabel: string;
    }
  | {
      kind: "blocked";
      raw: string;
    };

// Reports whether a UTF-16 code unit represents an ASCII control character (C0 or DEL).
function isAsciiControlCode(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

// Reports whether a string contains any ASCII control character that could smuggle headers or break URL parsing.
export function hasAsciiControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isAsciiControlCode(value.charCodeAt(i))) return true;
  }
  return false;
}

// Strips ASCII control characters from an untrusted URL or query parameter value.
export function stripAsciiControlCharacters(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    if (!isAsciiControlCode(raw.charCodeAt(i))) {
      out += raw[i];
    }
  }
  return out;
}

// Validates untrusted external URL targets against the http:, https:, and mailto: host allowlist.
export function classifyExternalUrl(
  rawHref: string | undefined,
): ClassifiedExternalUrl {
  const raw = typeof rawHref === "string" ? rawHref : "";
  const trimmed = raw.trim();
  if (trimmed.length === 0 || hasAsciiControlCharacter(trimmed)) {
    return { kind: "blocked", raw };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { kind: "blocked", raw };
  }

  if (parsed.protocol === "http:" || parsed.protocol === "https:") {
    if (!parsed.host) {
      return { kind: "blocked", raw };
    }
    return {
      kind: "allowed",
      url: parsed.toString(),
      protocol: parsed.protocol,
      hostLabel: parsed.host,
    };
  }

  if (parsed.protocol === "mailto:") {
    const recipient = parsed.pathname.trim();
    if (recipient.length === 0) {
      return { kind: "blocked", raw };
    }
    return {
      kind: "allowed",
      url: parsed.toString(),
      protocol: "mailto:",
      hostLabel: recipient,
    };
  }

  return { kind: "blocked", raw };
}
