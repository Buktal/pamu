/**
 * Pure form, grouping, and mutation helpers for External MCP management UI.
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
  cwd: string;
  envRows: EditableKeyValueRow[];
  url: string;
  authKind: "none" | "bearer" | "custom_headers";
  bearerToken: string;
  hasStoredBearerToken: boolean;
  bearerAction: SecretEditAction;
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
    cwd: "",
    envRows: [],
    url: "",
    authKind: "none",
    bearerToken: "",
    hasStoredBearerToken: false,
    bearerAction: "set",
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
      cwd: config.transport.cwd ?? "",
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
      headerRows: [],
    };
  }

  const auth = config.transport.auth;
  const authKind: ExternalMcpFormDraft["authKind"] =
    auth.kind === "bearer"
      ? "bearer"
      : auth.kind === "custom_headers"
        ? "custom_headers"
        : "none";
  const hasStoredBearer =
    auth.kind === "bearer" && Boolean(auth.tokenSecretRef);

  return {
    name: config.name,
    enabled: config.enabled,
    transportKind: config.transport.type,
    command: "",
    args: [],
    cwd: "",
    envRows: [],
    url: config.transport.url,
    authKind,
    bearerToken: "",
    hasStoredBearerToken: hasStoredBearer,
    bearerAction: hasStoredBearer ? "keep" : "set",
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
  const url = draft.url.trim();
  if (!/^https?:\/\/\S+/i.test(url)) return "validationUrlRequired";
  return null;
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
      cwd: draft.cwd.trim() || null,
      env,
    };
  }

  const headers: ExternalMcpHeaderPatch[] = draft.headerRows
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

// Returns true when a workspace-declared MCP server requires review or re-approval.
export function isMcpTrustActionRequired(
  server: Pick<McpServerState, "source" | "status" | "trustStatus">,
): boolean {
  return (
    server.source === "workspace_declaration" &&
    (server.status === "untrusted" ||
      server.trustStatus === "untrusted" ||
      server.trustStatus === "stale_digest" ||
      server.trustStatus === "revoked")
  );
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

// Groups and fuzzy-filters external MCP servers across Pamu User, Workspace `.mcp.json`, and Provider Native sections.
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

  return { userPamu, workspaceDeclaration, providerNative };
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
