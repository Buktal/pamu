/**
 * Pure form, grouping, and mutation helpers for External MCP management UI.
 * Mirrors URL validation rules from `core/provider-api/src/external_mcp/config.rs`
 * (placeholder substitution ensures `${env:...}` URL templates parse cleanly).
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpAuthPatch,
  ExternalMcpHeaderPatch,
  ExternalMcpServerConfig,
  ExternalMcpTransportInput,
  ExternalMcpTransportKind,
  McpFailureKind,
  McpServerState,
  ProviderEnvVarPatch,
  UpdateExternalMcpServerInput,
} from "@pamu/contracts";
import {
  compileSecretFieldPatch,
  type SecretEditMode,
} from "@/components/secret-field";
import { fuzzyFilter } from "@/lib/fuzzyFilter";
import { appToast } from "@/state";

/** Three-state secret field editing mode for sensitive env vars, headers, and Bearer tokens. */
export type SecretEditAction = SecretEditMode;

/** Editable key-value row backing both Stdio environment variables and HTTP/SSE headers. */
export interface EditableKeyValueRow {
  rowId: string;
  name: string;
  sensitive: boolean;
  value: string;
  hasStoredSecret: boolean;
  secretAction: SecretEditAction;
}

/** Mutable form draft state for creating or editing a user-level Pamu external MCP server. */
export interface ExternalMcpFormDraft {
  name: string;
  enabled: boolean;
  transportKind: ExternalMcpTransportKind;
  command: string;
  args: string[];
  envRows: EditableKeyValueRow[];
  url: string;
  authKind: "none" | "bearer" | "custom_headers" | "oauth";
  bearerToken: string;
  hasStoredBearerToken: boolean;
  bearerAction: SecretEditAction;
  oauthClientId: string;
  oauthClientSecret: string;
  hasStoredOAuthClientSecret: boolean;
  oauthClientSecretAction: SecretEditAction;
  oauthScopes: string;
  headerRows: EditableKeyValueRow[];
}

/** Grouped and filtered external MCP rows presented across the three Settings sections. */
export interface GroupedExternalMcpServers {
  userPamu: McpServerState[];
  workspaceDeclaration: McpServerState[];
  providerNative: McpServerState[];
}

// Creates a blank user external MCP form draft defaulting to local stdio transport.
export function createEmptyExternalMcpDraft(): ExternalMcpFormDraft {
  return {
    name: "",
    enabled: true,
    transportKind: "stdio",
    command: "",
    args: [],
    envRows: [],
    url: "",
    authKind: "none",
    bearerToken: "",
    hasStoredBearerToken: false,
    bearerAction: "set",
    oauthClientId: "",
    oauthClientSecret: "",
    hasStoredOAuthClientSecret: false,
    oauthClientSecretAction: "set",
    oauthScopes: "",
    headerRows: [],
  };
}

// Hydrates an edit form draft from persisted secret-free config without ever populating raw secrets.
export function draftFromExternalMcpConfig(
  config: ExternalMcpServerConfig,
): ExternalMcpFormDraft {
  if (config.transport.type === "stdio") {
    return {
      name: config.name,
      enabled: config.enabled,
      transportKind: "stdio",
      command: config.transport.command,
      args: [...config.transport.args],
      envRows: config.transport.env.map((entry, idx) => ({
        rowId: `env-${idx}-${entry.name}`,
        name: entry.name,
        sensitive: entry.sensitive,
        value: entry.sensitive ? "" : (entry.value ?? ""),
        hasStoredSecret: Boolean(entry.sensitive && entry.secretRef),
        secretAction: entry.sensitive && entry.secretRef ? "keep" : "set",
      })),
      url: "",
      authKind: "none",
      bearerToken: "",
      hasStoredBearerToken: false,
      bearerAction: "set",
      oauthClientId: "",
      oauthClientSecret: "",
      hasStoredOAuthClientSecret: false,
      oauthClientSecretAction: "set",
      oauthScopes: "",
      headerRows: [],
    };
  }

  const auth = config.transport.auth;
  const authKind: ExternalMcpFormDraft["authKind"] =
    auth.kind === "bearer"
      ? "bearer"
      : auth.kind === "custom_headers"
        ? "custom_headers"
        : auth.kind === "oauth"
          ? "oauth"
          : "none";
  const hasStoredBearer =
    auth.kind === "bearer" && Boolean(auth.tokenSecretRef);
  const hasStoredOAuthSecret =
    auth.kind === "oauth" && Boolean(auth.clientSecretRef);

  return {
    name: config.name,
    enabled: config.enabled,
    transportKind: config.transport.type,
    command: "",
    args: [],
    envRows: [],
    url: config.transport.url,
    authKind,
    bearerToken: "",
    hasStoredBearerToken: hasStoredBearer,
    bearerAction: hasStoredBearer ? "keep" : "set",
    oauthClientId: auth.kind === "oauth" ? (auth.clientId ?? "") : "",
    oauthClientSecret: "",
    hasStoredOAuthClientSecret: hasStoredOAuthSecret,
    oauthClientSecretAction: hasStoredOAuthSecret ? "keep" : "set",
    oauthScopes: auth.kind === "oauth" ? auth.scopes.join(" ") : "",
    headerRows: config.transport.headers.map((entry, idx) => ({
      rowId: `hdr-${idx}-${entry.name}`,
      name: entry.name,
      sensitive: entry.sensitive,
      value: entry.sensitive ? "" : (entry.value ?? ""),
      hasStoredSecret: Boolean(entry.sensitive && entry.secretRef),
      secretAction: entry.sensitive && entry.secretRef ? "keep" : "set",
    })),
  };
}

// Checks whether a URL string contains ASCII/Unicode whitespace or control characters.
function hasWhitespaceOrControlChar(value: string): boolean {
  if (/\s/.test(value)) return true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

// Mirrors `core/provider-api/src/external_mcp/config.rs::is_valid_remote_mcp_url_template(raw, false)`.
const MAX_EXTERNAL_MCP_URL_LEN = 2048;

// Returns whether `${...}` sits in the authority port position of an HTTP(S) URL template.
function isUrlPortPlaceholderPosition(prefix: string, suffix: string): boolean {
  if (!prefix.endsWith(":")) return false;
  const schemeSep = prefix.indexOf("://");
  if (schemeSep === -1) return false;
  const authority = prefix.slice(schemeSep + 3);
  if (/[/?#]/.test(authority)) return false;
  return !suffix || /^[/?#]/.test(suffix);
}

// Validates a remote MCP URL template permitting `${env:VAR}` placeholders and HTTP(S) schemes.
export function isValidRemoteMcpUrlTemplate(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_EXTERNAL_MCP_URL_LEN ||
    hasWhitespaceOrControlChar(trimmed)
  ) {
    return false;
  }
  let substituted = "";
  let rest = trimmed;
  let index = 0;
  while (true) {
    const start = rest.indexOf("${");
    if (start === -1) break;
    substituted += rest.slice(0, start);
    const after = rest.slice(start + 2);
    const end = after.indexOf("}");
    if (end === -1) return false;
    const inner = after.slice(0, end).trim();
    if (!inner.startsWith("env:") || !inner.slice(4).trim()) {
      return false;
    }
    const suffix = after.slice(end + 1);
    if (index === 0 && !substituted) {
      substituted += "https://placeholder.invalid";
    } else if (isUrlPortPlaceholderPosition(substituted, suffix)) {
      substituted += "8080";
    } else {
      substituted += "placeholder";
    }
    index += 1;
    rest = suffix;
  }
  substituted += rest;
  try {
    const parsed = new URL(substituted);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

// Validates form draft fields and returns the translation key suffix on error, or null when valid.
export function validateExternalMcpDraft(
  draft: ExternalMcpFormDraft,
):
  | "validationNameRequired"
  | "validationCommandRequired"
  | "validationUrlRequired"
  | null {
  if (!draft.name.trim()) return "validationNameRequired";
  if (draft.transportKind === "stdio") {
    if (!draft.command.trim()) return "validationCommandRequired";
    return null;
  }
  return isValidRemoteMcpUrlTemplate(draft.url)
    ? null
    : "validationUrlRequired";
}

// Converts an `ExternalMcpFormDraft` into the typed `ExternalMcpTransportInput` contract payload.
function buildTransportInput(
  draft: ExternalMcpFormDraft,
): ExternalMcpTransportInput {
  if (draft.transportKind === "stdio") {
    const args = draft.args
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    const env: ProviderEnvVarPatch[] = draft.envRows
      .filter((row) => row.name.trim().length > 0)
      .map((row) =>
        row.sensitive
          ? {
              name: row.name.trim(),
              sensitive: true,
              value: null,
              secret: compileSecretFieldPatch({
                hasStoredSecret: row.hasStoredSecret,
                mode: row.secretAction,
                inputValue: row.value,
              }),
            }
          : {
              name: row.name.trim(),
              sensitive: false,
              value: row.value,
              secret: null,
            },
      );
    return {
      type: "stdio",
      command: draft.command.trim(),
      args,
      env,
    };
  }

  const headers: ExternalMcpHeaderPatch[] =
    draft.authKind === "none" || draft.authKind === "oauth"
      ? []
      : draft.headerRows
          .filter((row) => row.name.trim().length > 0)
          .map((row) =>
            row.sensitive
              ? {
                  name: row.name.trim(),
                  sensitive: true,
                  value: null,
                  secret: compileSecretFieldPatch({
                    hasStoredSecret: row.hasStoredSecret,
                    mode: row.secretAction,
                    inputValue: row.value,
                  }),
                }
              : {
                  name: row.name.trim(),
                  sensitive: false,
                  value: row.value,
                  secret: { action: "clear" },
                },
          );

  const oauthScopes = draft.oauthScopes
    .split(/\s+/)
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);

  const auth: ExternalMcpAuthPatch =
    draft.authKind === "bearer"
      ? {
          kind: "bearer",
          token: compileSecretFieldPatch({
            hasStoredSecret: draft.hasStoredBearerToken,
            mode: draft.bearerAction,
            inputValue: draft.bearerToken,
          }),
        }
      : draft.authKind === "oauth"
        ? {
            kind: "oauth",
            clientId: draft.oauthClientId.trim() || null,
            clientSecret: compileSecretFieldPatch({
              hasStoredSecret: draft.hasStoredOAuthClientSecret,
              mode: draft.oauthClientSecretAction,
              inputValue: draft.oauthClientSecret,
            }),
            scopes: oauthScopes,
          }
        : draft.authKind === "custom_headers"
          ? { kind: "custom_headers" }
          : { kind: "none" };

  return {
    type: draft.transportKind,
    url: draft.url.trim(),
    headers,
    auth,
  };
}

// Builds a `CreateExternalMcpServerInput` payload from a validated form draft.
export function buildCreateExternalMcpInput(
  draft: ExternalMcpFormDraft,
): CreateExternalMcpServerInput {
  return {
    name: draft.name.trim(),
    enabled: draft.enabled,
    transport: buildTransportInput(draft),
  };
}

// Builds an `UpdateExternalMcpServerInput` payload preserving unchanged secrets via `{ action: "keep" }`.
export function buildUpdateExternalMcpInput(
  id: string,
  draft: ExternalMcpFormDraft,
): UpdateExternalMcpServerInput {
  return {
    id,
    name: draft.name.trim(),
    enabled: draft.enabled,
    transport: buildTransportInput(draft),
  };
}

// Strips credentials, query parameters, and fragments before showing or indexing an MCP URL.
export function redactMcpDisplayUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return trimmed.split(/[?#]/, 1)[0]?.replace(/\/\/[^/@]+@/, "//") ?? trimmed;
  }
}

// Builds searchable text for one MCP server including transport and redacted config details.
function buildMcpSearchText(
  server: McpServerState,
  userConfig?: ExternalMcpServerConfig,
): string {
  const parts = [
    server.name,
    server.sourceLabel,
    server.sourcePath ?? "",
    server.transportKind,
    formatMcpTransportTag(server.transportKind),
  ];
  if (server.source === "user_pamu" && userConfig) {
    if (userConfig.transport.type === "stdio") {
      parts.push(userConfig.transport.command, ...userConfig.transport.args);
    } else {
      parts.push(redactMcpDisplayUrl(userConfig.transport.url));
    }
  }
  return parts.filter(Boolean).join(" ");
}

// Assigns attention priority rank so needs-auth (0) and other failures (1) pin stably above normal rows (2).
export function getMcpServerAttentionRank(server: McpServerState): number {
  if (
    server.enabled &&
    (server.oauthStatus === "signed_out" || server.oauthStatus === "expired")
  ) {
    return 0;
  }
  if (server.status !== "failed") return 2;
  const kind = server.lastDiagnostic?.kind;
  if (kind === "http_unauthorized" || kind === "missing_credentials") {
    return 0;
  }
  return 1;
}

// Stably sorts servers so needs-auth and failed entries pin to the top without duplicating sections.
export function sortMcpServersAttentionFirst(
  servers: readonly McpServerState[],
): McpServerState[] {
  return [...servers].sort(
    (left, right) =>
      getMcpServerAttentionRank(left) - getMcpServerAttentionRank(right),
  );
}

// Groups, fuzzy-filters, and stably sorts external MCP servers across User, Workspace, and Provider Native sections.
export function groupMcpServers(
  servers: readonly McpServerState[],
  searchQuery: string,
  userConfigById?: ReadonlyMap<string, ExternalMcpServerConfig>,
): GroupedExternalMcpServers {
  const filtered = fuzzyFilter(servers, searchQuery, (srv) =>
    buildMcpSearchText(srv, userConfigById?.get(srv.id)),
  );

  const userPamu: McpServerState[] = [];
  const workspaceDeclaration: McpServerState[] = [];
  const providerNative: McpServerState[] = [];

  for (const srv of filtered) {
    if (srv.source === "user_pamu") {
      userPamu.push(srv);
    } else if (srv.source === "workspace_declaration") {
      workspaceDeclaration.push(srv);
    } else {
      providerNative.push(srv);
    }
  }

  return {
    userPamu: sortMcpServersAttentionFirst(userPamu),
    workspaceDeclaration: sortMcpServersAttentionFirst(workspaceDeclaration),
    providerNative: sortMcpServersAttentionFirst(providerNative),
  };
}

// Returns the structured failure kind key guaranteed to match `extensions.mcp.failureHint.<kind>`.
export function failureHintKeyForKind(
  kind: McpFailureKind,
): `extensions.mcp.failureHint.${McpFailureKind}` {
  return `extensions.mcp.failureHint.${kind}`;
}

// Computes the React remount key for the MCP form dialog so object-identity re-renders keep active edits.
export function buildExternalMcpFormKey(
  open: boolean,
  editingConfig: Pick<ExternalMcpServerConfig, "id"> | null,
): string {
  return `${open}:${editingConfig?.id ?? "new"}`;
}

/** Single-line subtitle metadata rendered beneath an MCP server row title. */
export interface McpServerSummary {
  text: string;
  mono: boolean;
  title?: string;
}

// Formats an MCP transport kind into its compact programmer-facing protocol tag.
function formatMcpTransportTag(kind: ExternalMcpTransportKind): string {
  switch (kind) {
    case "stdio":
      return "stdio";
    case "streamable_http":
      return "HTTP";
    case "sse":
      return "SSE";
  }
}

// Builds the concise single-line technical summary shown beneath a trusted MCP server row.
export function formatMcpServerSummary(params: {
  server: McpServerState;
  userConfig?: ExternalMcpServerConfig | null;
  statusLabel: string;
}): McpServerSummary {
  const { server, userConfig, statusLabel } = params;
  const tag = formatMcpTransportTag(server.transportKind);
  if (server.source === "user_pamu") {
    if (userConfig?.transport.type === "stdio") {
      const cmdLine = [
        userConfig.transport.command,
        ...userConfig.transport.args,
      ]
        .filter(Boolean)
        .join(" ");
      return {
        text: cmdLine ? `stdio · ${cmdLine}` : "stdio",
        mono: true,
        title: cmdLine || undefined,
      };
    }
    if (userConfig) {
      const redactedUrl = redactMcpDisplayUrl(userConfig.transport.url);
      return {
        text: redactedUrl
          ? `${formatMcpTransportTag(userConfig.transport.type)} · ${redactedUrl}`
          : formatMcpTransportTag(userConfig.transport.type),
        mono: true,
        title: redactedUrl || undefined,
      };
    }
    return server.status === "disconnected"
      ? { text: tag, mono: false }
      : { text: `${tag} · ${statusLabel}`, mono: false };
  }
  if (server.source === "workspace_declaration") {
    if (server.sourcePath && server.sourcePath !== ".mcp.json") {
      return {
        text: `${tag} · ${server.sourcePath}`,
        mono: true,
        title: server.sourcePath,
      };
    }
    return server.status === "disconnected"
      ? { text: tag, mono: false }
      : { text: `${tag} · ${statusLabel}`, mono: false };
  }
  const origin = server.sourceLabel || server.sourcePath || "";
  return {
    text: origin ? `${tag} · ${origin}` : tag,
    mono: false,
    title: server.sourcePath ?? (origin || undefined),
  };
}

// Runs an external MCP mutation while managing busy state and surfacing error toasts on rejection.
export async function runMcpBusyMutation(
  setBusy: (busy: boolean) => void,
  operation: () => Promise<void>,
): Promise<boolean> {
  setBusy(true);
  try {
    await operation();
    return true;
  } catch (error) {
    appToast.errorFromUnknown(error, "errors.saveSettingsFailed");
    return false;
  } finally {
    setBusy(false);
  }
}
