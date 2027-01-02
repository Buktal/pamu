/**
 * Pure validation and payload builders for Global Outbound Proxy and Custom Root CA settings.
 * Mirrors Rust proxy URL validation rules defined in `core/platform/src/http/`.
 */

import type {
  OutboundProxyMode,
  OutboundProxySettings,
  OutboundProxySettingsPatch,
} from "@pamu/contracts";
import { normalizePathInput } from "@/state/settings/desktopSettingsModel";

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks5:", "socks5h:"];

// Normalizes a user-entered proxy URL, prepending `http://` when no scheme is supplied.
export function normalizeCustomProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("://")) return trimmed;
  return `http://${trimmed}`;
}

// Validates a custom outbound proxy URL at the UI boundary mirroring Rust OutboundProxySettings.
export function isValidCustomProxyUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;
  const hasScheme = trimmed.includes("://");
  const isBareHostPort = /^(\[[^\]]+\]|[^/\s:?#]+):\d+$/.test(trimmed);
  if (!hasScheme && !isBareHostPort) return false;
  try {
    const parsed = new URL(normalizeCustomProxyUrl(trimmed));
    return (
      ALLOWED_PROXY_SCHEMES.includes(parsed.protocol) &&
      Boolean(parsed.hostname) &&
      parsed.username === "" &&
      parsed.password === ""
    );
  } catch {
    return false;
  }
}

// Builds a safe outbound proxy update patch, scrubbing invalid custom URLs when switching off custom mode.
export function buildOutboundProxySavePayload(params: {
  nextMode: OutboundProxyMode;
  draftCustomUrl: string;
  draftNoProxy: string;
  draftUsername?: string;
  draftPassword?: string;
  clearPassword?: boolean;
  persistedCustomUrl: string | null;
}): OutboundProxySettingsPatch {
  const noProxy = params.draftNoProxy.trim() || null;
  const username = params.draftUsername?.trim() || null;
  const password = params.clearPassword
    ? null
    : params.draftPassword && params.draftPassword.length > 0
      ? params.draftPassword
      : undefined;
  if (params.nextMode === "custom") {
    const trimmedUrl = params.draftCustomUrl.trim();
    return {
      mode: "custom",
      customUrl: trimmedUrl ? normalizeCustomProxyUrl(trimmedUrl) : null,
      noProxy,
      username,
      ...(password !== undefined ? { password } : {}),
    };
  }
  const trimmedDraftUrl = params.draftCustomUrl.trim();
  const customUrl = isValidCustomProxyUrl(trimmedDraftUrl)
    ? normalizeCustomProxyUrl(trimmedDraftUrl)
    : params.persistedCustomUrl &&
        isValidCustomProxyUrl(params.persistedCustomUrl)
      ? normalizeCustomProxyUrl(params.persistedCustomUrl)
      : null;
  return {
    mode: params.nextMode,
    customUrl,
    noProxy,
    username,
    ...(password !== undefined ? { password } : {}),
  };
}

// Builds a proxy patch updating strictly `customCaCertPath` while preserving active proxy mode and fields.
export function buildCustomCaCertSavePayload(
  current: OutboundProxySettings,
  nextRawPath: string | null,
): OutboundProxySettingsPatch {
  return {
    mode: current.mode,
    customUrl: current.customUrl,
    noProxy: current.noProxy,
    username: current.username,
    customCaCertPath:
      nextRawPath !== null ? normalizePathInput(nextRawPath) : null,
  };
}
