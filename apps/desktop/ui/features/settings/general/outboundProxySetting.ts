/**
 * Pure URL/credential/CA payload helpers and stateful controller hook for Global Outbound Proxy
 * and Custom Root CA settings. Mirrors Rust proxy URL validation rules defined in
 * `core/platform/src/http/`, preserves unsaved user drafts across failed saves / optimistic
 * rollbacks, and auto-splits pasted proxy URLs carrying embedded `user:pass@` credentials.
 */

import type {
  OutboundProxyMode,
  OutboundProxySettings,
  OutboundProxySettingsPatch,
} from "@pamu/contracts";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useSettingsStore } from "@/state";
import { normalizePathInput } from "@/state/settings/desktopSettingsModel";

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks5:", "socks5h:"];

export interface ParsedProxyUrlWithCredentials {
  cleanUrl: string;
  username: string;
  password: string;
}

interface PersistedProxySnapshot {
  mode: OutboundProxyMode;
  customUrl: string;
  noProxy: string;
  username: string;
}

interface DraftState {
  mode: OutboundProxyMode;
  customUrl: string;
  noProxy: string;
  username: string;
  password: string;
  clearPassword: boolean;
}

// Safely decodes a percent-encoded credential component without throwing on raw `%` sequences.
function safeDecodeUriComponent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

// Extracts the stable comparable fields from persisted outbound proxy settings.
function snapshotPersistedProxy(
  proxy: OutboundProxySettings,
): PersistedProxySnapshot {
  return {
    mode: proxy.mode,
    customUrl: proxy.customUrl ?? "",
    noProxy: proxy.noProxy ?? "",
    username: proxy.username ?? "",
  };
}

// Checks whether two persisted outbound proxy snapshots hold identical comparable fields.
function samePersistedProxy(
  a: PersistedProxySnapshot,
  b: PersistedProxySnapshot,
): boolean {
  return (
    a.mode === b.mode &&
    a.customUrl === b.customUrl &&
    a.noProxy === b.noProxy &&
    a.username === b.username
  );
}

// Normalizes a user-entered proxy URL, prepending `http://` when no scheme is supplied.
export function normalizeCustomProxyUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("://")) return trimmed;
  return `http://${trimmed}`;
}

// Detects a proxy URL carrying embedded `user[:pass]@` credentials and splits it into a clean
// credential-free proxy URL alongside decoded username and password strings.
export function parseProxyUrlWithCredentials(
  raw: string,
): ParsedProxyUrlWithCredentials | null {
  if (/[\r\n\0]/.test(raw)) {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed.includes("@")) {
    return null;
  }
  const hasScheme = trimmed.includes("://");
  const candidate = hasScheme ? trimmed : `http://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (
      !ALLOWED_PROXY_SCHEMES.includes(parsed.protocol) ||
      !parsed.hostname ||
      (parsed.username === "" && parsed.password === "")
    ) {
      return null;
    }
    const hostPort = parsed.port
      ? `${parsed.hostname}:${parsed.port}`
      : parsed.hostname;
    return {
      cleanUrl: `${parsed.protocol}//${hostPort}`,
      username: safeDecodeUriComponent(parsed.username),
      password: safeDecodeUriComponent(parsed.password),
    };
  } catch {
    return null;
  }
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

// Creates a clean draft state initialized from a persisted outbound proxy snapshot.
function draftFromPersisted(snapshot: PersistedProxySnapshot): DraftState {
  return {
    mode: snapshot.mode,
    customUrl: snapshot.customUrl,
    noProxy: snapshot.noProxy,
    username: snapshot.username,
    password: "",
    clearPassword: false,
  };
}

// Updates draft state for a custom proxy URL change, auto-splitting pasted `user:pass@` URLs.
export function applyCustomProxyUrlDraftChange(
  draft: DraftState,
  raw: string,
): DraftState {
  const extracted = parseProxyUrlWithCredentials(raw);
  if (!extracted) {
    return { ...draft, customUrl: raw };
  }
  return {
    ...draft,
    customUrl: extracted.cleanUrl,
    username: extracted.username,
    password:
      extracted.password.length > 0 ? extracted.password : draft.password,
    clearPassword: extracted.password.length > 0 ? false : draft.clearPassword,
  };
}

// Commits a proxy update via `settingsStore`, syncing draft on success and preserving it on failure.
async function commitOutboundProxyUpdate(params: {
  payload: OutboundProxySettingsPatch;
  revertModeOnFailure: boolean;
  setOutboundProxy: (patch: OutboundProxySettingsPatch) => Promise<boolean>;
  savingRef: React.MutableRefObject<boolean>;
  lastPersistedRef: React.MutableRefObject<PersistedProxySnapshot>;
  setSaving: (value: boolean) => void;
  setDraft: React.Dispatch<React.SetStateAction<DraftState>>;
  setSavedNotice: (value: boolean) => void;
}): Promise<void> {
  params.savingRef.current = true;
  params.setSaving(true);
  try {
    const ok = await params.setOutboundProxy(params.payload);
    const persisted = snapshotPersistedProxy(
      useSettingsStore.getState().settings.outboundProxy,
    );
    params.lastPersistedRef.current = persisted;
    if (ok) {
      params.setDraft(draftFromPersisted(persisted));
      params.setSavedNotice(true);
    } else if (params.revertModeOnFailure) {
      params.setDraft((prev) => ({ ...prev, mode: persisted.mode }));
    }
  } finally {
    params.savingRef.current = false;
    params.setSaving(false);
  }
}

// Checks whether local proxy draft fields diverge from persisted outbound proxy settings.
function isProxyDraftDirty(
  draft: DraftState,
  proxy: OutboundProxySettings,
): boolean {
  return (
    draft.mode !== proxy.mode ||
    draft.customUrl.trim() !== (proxy.customUrl ?? "").trim() ||
    draft.noProxy.trim() !== (proxy.noProxy ?? "").trim() ||
    draft.username.trim() !== (proxy.username ?? "").trim() ||
    draft.password.length > 0 ||
    draft.clearPassword
  );
}

// Builds input change handlers for the custom outbound proxy draft form.
function createProxyDraftFieldHandlers(
  setDraft: React.Dispatch<React.SetStateAction<DraftState>>,
  setError: (value: string | null) => void,
  setSavedNotice: (value: boolean) => void,
) {
  const updateDraft = (patch: Partial<DraftState>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
    setSavedNotice(false);
  };
  return {
    handleCustomUrlChange: (raw: string) => {
      setDraft((prev) => applyCustomProxyUrlDraftChange(prev, raw));
      setError(null);
      setSavedNotice(false);
    },
    handleNoProxyChange: (noProxy: string) => updateDraft({ noProxy }),
    handleUsernameChange: (username: string) => updateDraft({ username }),
    handlePasswordChange: (password: string) => updateDraft({ password }),
    handleToggleClearPassword: () => {
      setDraft((prev) => ({
        ...prev,
        clearPassword: !prev.clearPassword,
        password: "",
      }));
      setSavedNotice(false);
    },
  };
}

// Manages local proxy draft state, credential URL auto-parsing, and failure-safe draft preservation.
export function useOutboundProxySetting() {
  const { t } = useTranslation();
  const proxy = useSettingsStore((state) => state.settings.outboundProxy);
  const setOutboundProxy = useSettingsStore((state) => state.setOutboundProxy);

  const initialSnapshot = snapshotPersistedProxy(proxy);
  const [draft, setDraft] = useState<DraftState>(() =>
    draftFromPersisted(initialSnapshot),
  );
  const [error, setError] = useState<string | null>(null);
  const [savedNotice, setSavedNotice] = useState(false);
  const [saving, setSaving] = useState(false);

  const lastPersistedRef = useRef<PersistedProxySnapshot>(initialSnapshot);
  const savingRef = useRef(false);
  const urlInputId = useId();

  // Syncs local fields only on genuine external store updates, never on optimistic save/rollback cycles.
  useEffect(() => {
    if (savingRef.current) return;
    const nextSnapshot = snapshotPersistedProxy(proxy);
    if (samePersistedProxy(lastPersistedRef.current, nextSnapshot)) return;
    lastPersistedRef.current = nextSnapshot;
    setDraft(draftFromPersisted(nextSnapshot));
  }, [proxy]);

  // Clears a staged password-removal flag if the vaulted password reference disappears externally.
  useEffect(() => {
    if (!proxy.passwordSecretRef) {
      setDraft((prev) =>
        prev.clearPassword ? { ...prev, clearPassword: false } : prev,
      );
    }
  }, [proxy.passwordSecretRef]);

  const runCommit = (
    payload: OutboundProxySettingsPatch,
    revertModeOnFailure: boolean,
  ) =>
    commitOutboundProxyUpdate({
      payload,
      revertModeOnFailure,
      setOutboundProxy,
      savingRef,
      lastPersistedRef,
      setSaving,
      setDraft,
      setSavedNotice,
    });

  const handleModeChange = async (nextMode: OutboundProxyMode) => {
    setDraft((prev) => ({ ...prev, mode: nextMode }));
    setError(null);
    setSavedNotice(false);
    if (nextMode === "custom") return;
    await runCommit(
      buildOutboundProxySavePayload({
        nextMode,
        draftCustomUrl: draft.customUrl,
        draftNoProxy: draft.noProxy,
        draftUsername: draft.username,
        persistedCustomUrl: proxy.customUrl,
      }),
      true,
    );
  };

  const handleSaveCustom = async () => {
    setError(null);
    setSavedNotice(false);
    if (draft.mode === "custom" && !isValidCustomProxyUrl(draft.customUrl)) {
      setError(t("settings.general.outboundProxy.errorInvalidUrl"));
      return;
    }
    await runCommit(
      buildOutboundProxySavePayload({
        nextMode: draft.mode,
        draftCustomUrl: draft.customUrl,
        draftNoProxy: draft.noProxy,
        draftUsername: draft.username,
        draftPassword: draft.password,
        clearPassword: draft.clearPassword,
        persistedCustomUrl: proxy.customUrl,
      }),
      false,
    );
  };

  return {
    ...draft,
    hasSavedPassword: Boolean(proxy.passwordSecretRef),
    isDirty: isProxyDraftDirty(draft, proxy),
    saving,
    urlInputId,
    error,
    savedNotice,
    handleModeChange,
    ...createProxyDraftFieldHandlers(setDraft, setError, setSavedNotice),
    handleSaveCustom,
  };
}
