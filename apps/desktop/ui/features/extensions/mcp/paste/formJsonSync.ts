/**
 * Secret-safe bidirectional Form <-> JSON serialization and restoration for External MCP.
 * Masks stored and newly entered secrets in JSON view using a deterministic sentinel,
 * restores unchanged masked keys on parse, and explicitly rejects unknown or renamed
 * masked keys so credentials are never silently cleared or saved as placeholder bullets.
 */
import type {
  CreateExternalMcpServerInput,
  ExternalMcpHeaderPatch,
  ProviderEnvVarPatch,
} from "@pamu/contracts";
import {
  buildCreateExternalMcpInput,
  createEmptyExternalMcpDraft,
  type EditableKeyValueRow,
  type ExternalMcpFormDraft,
  type SecretEditAction,
} from "@/features/extensions/mcp/mcpHelpers";
import type {
  McpJsonPasteParseResult,
  ParsedMcpJsonServer,
} from "./entryBuilder";
import { parseMcpJsonSnippet } from "./parseSnippet";

/** Deterministic visual mask placed in JSON view for stored or sensitive credentials. */
export const MCP_MASKED_SECRET_SENTINEL = "••••••••";

/** In-memory secret state tracked per key across a Form -> JSON -> Form round-trip. */
export interface McpMaskedSecretEntry {
  hasStoredSecret: boolean;
  secretAction: SecretEditAction;
  value: string;
}

/** Explicit sensitivity and stored-secret metadata preserved across Form <-> JSON round-trips. */
export interface McpKeyMetadataEntry {
  sensitive: boolean;
  hasStoredSecret: boolean;
}

/** Secret and sensitivity snapshot keyed by canonical env var (uppercase), header (lowercase), Bearer slot, and OAuth client secret. */
export interface McpSecretSnapshot {
  envByUpperName: ReadonlyMap<string, McpMaskedSecretEntry>;
  headerByLowerName: ReadonlyMap<string, McpMaskedSecretEntry>;
  envMetaByUpperName?: ReadonlyMap<string, McpKeyMetadataEntry>;
  headerMetaByLowerName?: ReadonlyMap<string, McpKeyMetadataEntry>;
  bearer: McpMaskedSecretEntry | null;
  oauthClientSecret?: McpMaskedSecretEntry | null;
}

/** Shared empty secret snapshot for fresh create flows with no prior masked secrets. */
export const EMPTY_MCP_SECRET_SNAPSHOT: McpSecretSnapshot = {
  envByUpperName: new Map(),
  headerByLowerName: new Map(),
  envMetaByUpperName: new Map(),
  headerMetaByLowerName: new Map(),
  bearer: null,
  oauthClientSecret: null,
};

export type MaskedMcpDraftParseResult =
  | {
      ok: true;
      draft: ExternalMcpFormDraft;
      snapshot: McpSecretSnapshot;
    }
  | Extract<McpJsonPasteParseResult, { ok: false }>;

export type MaskedCreateBatchResult =
  | {
      ok: true;
      inputs: CreateExternalMcpServerInput[];
    }
  | Extract<McpJsonPasteParseResult, { ok: false }>;

// Returns true when a form draft carries any user-entered configuration worth serializing to JSON.
export function hasMeaningfulMcpDraftContent(
  draft: ExternalMcpFormDraft,
): boolean {
  return Boolean(
    draft.name.trim() ||
      draft.command.trim() ||
      draft.args.length > 0 ||
      draft.envRows.some((row) => row.name.trim().length > 0) ||
      draft.url.trim() ||
      draft.hasStoredBearerToken ||
      draft.bearerToken.trim() ||
      draft.authKind === "oauth" ||
      draft.oauthClientId.trim() ||
      draft.hasStoredOAuthClientSecret ||
      draft.oauthClientSecret.trim() ||
      draft.oauthScopes.trim() ||
      draft.headerRows.some((row) => row.name.trim().length > 0),
  );
}

// Returns true when a secret row carries an active stored or newly entered secret to mask.
function shouldMaskRowSecret(row: EditableKeyValueRow): boolean {
  if (!row.sensitive) return false;
  if (row.secretAction === "clear") return false;
  if (row.hasStoredSecret && row.secretAction === "keep") return true;
  return row.secretAction === "set" && row.value.trim().length > 0;
}

// Serializes a stdio ExternalMcpFormDraft into pretty JSON with sensitive env values masked and metadata preserved.
function serializeStdioDraftToMaskedJson(
  draft: ExternalMcpFormDraft,
  serverName: string,
): { json: string; snapshot: McpSecretSnapshot } {
  const envByUpperName = new Map<string, McpMaskedSecretEntry>();
  const envMetaByUpperName = new Map<string, McpKeyMetadataEntry>();
  const envObj: Record<string, string> = {};
  for (const row of draft.envRows) {
    const key = row.name.trim();
    if (!key) continue;
    const canonical = key.toUpperCase();
    envMetaByUpperName.set(canonical, {
      sensitive: row.sensitive,
      hasStoredSecret: row.hasStoredSecret,
    });
    if (shouldMaskRowSecret(row)) {
      envByUpperName.set(canonical, {
        hasStoredSecret: row.hasStoredSecret,
        secretAction: row.secretAction,
        value: row.value,
      });
      envObj[key] = MCP_MASKED_SECRET_SENTINEL;
    } else {
      envObj[key] = row.value;
    }
  }
  const serverBody: Record<string, unknown> = {
    command: draft.command.trim(),
    ...(draft.args.length > 0 ? { args: draft.args } : undefined),
    ...(Object.keys(envObj).length > 0 ? { env: envObj } : undefined),
  };
  return {
    json: JSON.stringify({ mcpServers: { [serverName]: serverBody } }, null, 2),
    snapshot: {
      envByUpperName,
      headerByLowerName: new Map(),
      envMetaByUpperName,
      headerMetaByLowerName: new Map(),
      bearer: null,
      oauthClientSecret: null,
    },
  };
}

// Serializes remote Bearer token and custom headers with sensitive values masked and metadata preserved.
function serializeRemoteHeadersToMaskedJson(draft: ExternalMcpFormDraft): {
  headersObj: Record<string, string>;
  headerByLowerName: Map<string, McpMaskedSecretEntry>;
  headerMetaByLowerName: Map<string, McpKeyMetadataEntry>;
  bearer: McpMaskedSecretEntry | null;
} {
  const headersObj: Record<string, string> = {};
  const headerByLowerName = new Map<string, McpMaskedSecretEntry>();
  const headerMetaByLowerName = new Map<string, McpKeyMetadataEntry>();
  let bearer: McpMaskedSecretEntry | null = null;

  const hasActiveBearer =
    draft.authKind === "bearer" &&
    draft.bearerAction !== "clear" &&
    ((draft.hasStoredBearerToken && draft.bearerAction === "keep") ||
      (draft.bearerAction === "set" && draft.bearerToken.trim().length > 0));

  if (hasActiveBearer) {
    bearer = {
      hasStoredSecret: draft.hasStoredBearerToken,
      secretAction: draft.bearerAction,
      value: draft.bearerToken,
    };
    headersObj.Authorization = `Bearer ${MCP_MASKED_SECRET_SENTINEL}`;
  }

  for (const row of draft.headerRows) {
    const key = row.name.trim();
    if (!key) continue;
    const canonical = key.toLowerCase();
    if (
      canonical === "authorization" &&
      (hasActiveBearer || draft.authKind === "oauth")
    ) {
      continue;
    }
    headerMetaByLowerName.set(canonical, {
      sensitive: row.sensitive,
      hasStoredSecret: row.hasStoredSecret,
    });
    if (shouldMaskRowSecret(row)) {
      headerByLowerName.set(canonical, {
        hasStoredSecret: row.hasStoredSecret,
        secretAction: row.secretAction,
        value: row.value,
      });
      headersObj[key] = MCP_MASKED_SECRET_SENTINEL;
    } else {
      headersObj[key] = row.value;
    }
  }

  return { headersObj, headerByLowerName, headerMetaByLowerName, bearer };
}

// Serializes remote OAuth 2.1 auth fields with any stored or entered client secret masked.
function serializeOAuthAuthToMaskedJson(draft: ExternalMcpFormDraft): {
  authObj: Record<string, unknown> | undefined;
  oauthClientSecret: McpMaskedSecretEntry | null;
} {
  if (draft.authKind !== "oauth") {
    return { authObj: undefined, oauthClientSecret: null };
  }
  const hasActiveOAuthSecret =
    draft.oauthClientSecretAction !== "clear" &&
    ((draft.hasStoredOAuthClientSecret &&
      draft.oauthClientSecretAction === "keep") ||
      (draft.oauthClientSecretAction === "set" &&
        draft.oauthClientSecret.trim().length > 0));
  const oauthClientSecret: McpMaskedSecretEntry | null = hasActiveOAuthSecret
    ? {
        hasStoredSecret: draft.hasStoredOAuthClientSecret,
        secretAction: draft.oauthClientSecretAction,
        value: draft.oauthClientSecret,
      }
    : null;
  const scopes = draft.oauthScopes
    .split(/\s+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const authObj: Record<string, unknown> = {
    kind: "oauth",
    ...(draft.oauthClientId.trim()
      ? { clientId: draft.oauthClientId.trim() }
      : undefined),
    ...(hasActiveOAuthSecret
      ? { clientSecret: MCP_MASKED_SECRET_SENTINEL }
      : undefined),
    ...(scopes.length > 0 ? { scopes } : undefined),
  };
  return { authObj, oauthClientSecret };
}

// Serializes an ExternalMcpFormDraft into pretty JSON with all existing/entered secrets masked.
export function serializeMcpDraftToMaskedJson(draft: ExternalMcpFormDraft): {
  json: string;
  snapshot: McpSecretSnapshot;
} {
  const serverName = draft.name.trim() || "mcp-server";
  if (draft.transportKind === "stdio") {
    return serializeStdioDraftToMaskedJson(draft, serverName);
  }
  const { headersObj, headerByLowerName, headerMetaByLowerName, bearer } =
    serializeRemoteHeadersToMaskedJson(draft);
  const { authObj, oauthClientSecret } = serializeOAuthAuthToMaskedJson(draft);
  const explicitAuthObj =
    authObj ??
    (draft.authKind === "none" && Object.keys(headersObj).length > 0
      ? { kind: "none" }
      : undefined);
  const serverBody: Record<string, unknown> = {
    type: draft.transportKind,
    url: draft.url.trim(),
    ...(explicitAuthObj ? { auth: explicitAuthObj } : undefined),
    ...(Object.keys(headersObj).length > 0
      ? { headers: headersObj }
      : undefined),
  };
  return {
    json: JSON.stringify({ mcpServers: { [serverName]: serverBody } }, null, 2),
    snapshot: {
      envByUpperName: new Map(),
      headerByLowerName,
      envMetaByUpperName: new Map(),
      headerMetaByLowerName,
      bearer,
      oauthClientSecret,
    },
  };
}

// Extracts the effective string value from a parsed env or header patch entry.
function readPatchRawValue(
  entry: ProviderEnvVarPatch | ExternalMcpHeaderPatch,
): string {
  if (entry.sensitive) {
    return entry.secret?.action === "set" ? (entry.secret.value ?? "") : "";
  }
  return entry.value ?? "";
}

// Resolves masked env or header patches against a secret & sensitivity snapshot, rejecting unknown
// masked keys while preserving explicit sensitivity flags and stored-secret clear semantics.
function resolveMaskedKeyValueRows(params: {
  serverName: string;
  patches: readonly (ProviderEnvVarPatch | ExternalMcpHeaderPatch)[];
  priorByCanonical: ReadonlyMap<string, McpMaskedSecretEntry>;
  priorMetaByCanonical?: ReadonlyMap<string, McpKeyMetadataEntry>;
  canonicalize: (name: string) => string;
  rowPrefix: "env" | "hdr";
  unknownErrorCode:
    | "validationJsonUnknownMaskedEnv"
    | "validationJsonUnknownMaskedHeader";
}):
  | {
      ok: true;
      rows: EditableKeyValueRow[];
      nextMap: Map<string, McpMaskedSecretEntry>;
      nextMetaMap: Map<string, McpKeyMetadataEntry>;
    }
  | Extract<McpJsonPasteParseResult, { ok: false }> {
  const {
    serverName,
    patches,
    priorByCanonical,
    priorMetaByCanonical,
    canonicalize,
    rowPrefix,
    unknownErrorCode,
  } = params;
  const rows: EditableKeyValueRow[] = [];
  const nextMap = new Map<string, McpMaskedSecretEntry>();
  const nextMetaMap = new Map<string, McpKeyMetadataEntry>();

  for (let idx = 0; idx < patches.length; idx += 1) {
    const entry = patches[idx];
    if (!entry) continue;
    const rawVal = readPatchRawValue(entry);
    const canonical = canonicalize(entry.name);
    const prior = priorByCanonical.get(canonical);
    const priorMeta = priorMetaByCanonical?.get(canonical);

    if (rawVal.includes(MCP_MASKED_SECRET_SENTINEL)) {
      if (rawVal.trim() !== MCP_MASKED_SECRET_SENTINEL || !prior) {
        return unknownErrorCode === "validationJsonUnknownMaskedEnv"
          ? {
              ok: false,
              errorCode: unknownErrorCode,
              serverName,
              envName: entry.name,
            }
          : {
              ok: false,
              errorCode: unknownErrorCode,
              serverName,
              headerName: entry.name,
            };
      }
      nextMap.set(canonical, prior);
      nextMetaMap.set(canonical, {
        sensitive: true,
        hasStoredSecret: prior.hasStoredSecret,
      });
      rows.push({
        rowId: `${rowPrefix}-${idx}-${entry.name}`,
        name: entry.name,
        sensitive: true,
        value: prior.value,
        hasStoredSecret: prior.hasStoredSecret,
        secretAction: prior.secretAction,
      });
      continue;
    }

    const sensitive =
      priorMeta !== undefined
        ? priorMeta.sensitive
        : Boolean(entry.sensitive) || Boolean(prior);
    const hasStoredSecret =
      prior?.hasStoredSecret ?? priorMeta?.hasStoredSecret ?? false;
    const secretAction: SecretEditAction = sensitive
      ? rawVal.trim().length > 0
        ? "set"
        : hasStoredSecret
          ? "clear"
          : "set"
      : "set";
    const row: EditableKeyValueRow = {
      rowId: `${rowPrefix}-${idx}-${entry.name}`,
      name: entry.name,
      sensitive,
      value: rawVal,
      hasStoredSecret,
      secretAction,
    };
    nextMetaMap.set(canonical, {
      sensitive: row.sensitive,
      hasStoredSecret: row.hasStoredSecret,
    });
    if (shouldMaskRowSecret(row)) {
      nextMap.set(canonical, {
        hasStoredSecret: row.hasStoredSecret,
        secretAction: row.secretAction,
        value: row.value,
      });
    }
    rows.push(row);
  }

  return { ok: true, rows, nextMap, nextMetaMap };
}

// Resolves stdio env patches against a secret snapshot, rejecting unknown/renamed masked keys.
function resolveMaskedEnvRows(
  serverName: string,
  patches: readonly ProviderEnvVarPatch[],
  snapshot: McpSecretSnapshot,
):
  | {
      ok: true;
      rows: EditableKeyValueRow[];
      nextEnvMap: Map<string, McpMaskedSecretEntry>;
      nextEnvMetaMap: Map<string, McpKeyMetadataEntry>;
    }
  | Extract<McpJsonPasteParseResult, { ok: false }> {
  const resolved = resolveMaskedKeyValueRows({
    serverName,
    patches,
    priorByCanonical: snapshot.envByUpperName,
    priorMetaByCanonical: snapshot.envMetaByUpperName,
    canonicalize: (name) => name.toUpperCase(),
    rowPrefix: "env",
    unknownErrorCode: "validationJsonUnknownMaskedEnv",
  });
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    rows: resolved.rows,
    nextEnvMap: resolved.nextMap,
    nextEnvMetaMap: resolved.nextMetaMap,
  };
}

interface ResolvedRemoteAuthFields {
  authKind: ExternalMcpFormDraft["authKind"];
  bearerToken: string;
  hasStoredBearerToken: boolean;
  bearerAction: SecretEditAction;
  nextBearer: McpMaskedSecretEntry | null;
  oauthClientId: string;
  oauthClientSecret: string;
  hasStoredOAuthClientSecret: boolean;
  oauthClientSecretAction: SecretEditAction;
  oauthScopes: string;
  nextOAuthClientSecret: McpMaskedSecretEntry | null;
}

// Restores one masked secret slot (Bearer token or OAuth client secret) against its snapshot entry.
function resolveMaskedAuthSlot(params: {
  serverName: string;
  headerName: string;
  rawValue: string;
  prior: McpMaskedSecretEntry | null | undefined;
  emptyAction: SecretEditAction;
}):
  | {
      ok: true;
      value: string;
      hasStoredSecret: boolean;
      action: SecretEditAction;
      nextEntry: McpMaskedSecretEntry | null;
    }
  | Extract<McpJsonPasteParseResult, { ok: false }> {
  const { serverName, headerName, rawValue, prior, emptyAction } = params;
  if (rawValue.includes(MCP_MASKED_SECRET_SENTINEL)) {
    if (rawValue.trim() !== MCP_MASKED_SECRET_SENTINEL || !prior) {
      return {
        ok: false,
        errorCode: "validationJsonUnknownMaskedHeader",
        serverName,
        headerName,
      };
    }
    return {
      ok: true,
      value: prior.value,
      hasStoredSecret: prior.hasStoredSecret,
      action: prior.secretAction,
      nextEntry: prior,
    };
  }
  const hasStoredSecret = prior?.hasStoredSecret ?? false;
  if (rawValue.trim().length > 0) {
    return {
      ok: true,
      value: rawValue,
      hasStoredSecret,
      action: "set",
      nextEntry: { hasStoredSecret, secretAction: "set", value: rawValue },
    };
  }
  return {
    ok: true,
    value: "",
    hasStoredSecret,
    action: emptyAction,
    nextEntry: null,
  };
}

// Resolves remote auth fields (Bearer or OAuth) against a secret snapshot.
function resolveMaskedRemoteAuth(
  serverName: string,
  auth: Extract<
    CreateExternalMcpServerInput["transport"],
    { type: "streamable_http" | "sse" }
  >["auth"],
  snapshot: McpSecretSnapshot,
):
  | { ok: true; fields: ResolvedRemoteAuthFields }
  | Extract<McpJsonPasteParseResult, { ok: false }> {
  const resolvedAuth = auth ?? { kind: "none" as const };
  const fields: ResolvedRemoteAuthFields = {
    authKind: resolvedAuth.kind,
    bearerToken: "",
    hasStoredBearerToken: false,
    bearerAction: "set",
    nextBearer: null,
    oauthClientId: "",
    oauthClientSecret: "",
    hasStoredOAuthClientSecret: false,
    oauthClientSecretAction: "set",
    oauthScopes: "",
    nextOAuthClientSecret: null,
  };
  if (resolvedAuth.kind === "oauth") {
    fields.oauthClientId = resolvedAuth.clientId ?? "";
    fields.oauthScopes = (resolvedAuth.scopes ?? []).join(" ");
    const slot = resolveMaskedAuthSlot({
      serverName,
      headerName: "auth.clientSecret",
      rawValue:
        resolvedAuth.clientSecret?.action === "set"
          ? (resolvedAuth.clientSecret.value ?? "")
          : "",
      prior: snapshot.oauthClientSecret,
      emptyAction: "clear",
    });
    if (!slot.ok) return slot;
    fields.oauthClientSecret = slot.value;
    fields.hasStoredOAuthClientSecret = slot.hasStoredSecret;
    fields.oauthClientSecretAction = slot.action;
    fields.nextOAuthClientSecret = slot.nextEntry;
  } else if (resolvedAuth.kind === "bearer") {
    const slot = resolveMaskedAuthSlot({
      serverName,
      headerName: "Authorization",
      rawValue:
        resolvedAuth.token?.action === "set"
          ? (resolvedAuth.token.value ?? "")
          : "",
      prior: snapshot.bearer,
      emptyAction: "set",
    });
    if (!slot.ok) return slot;
    fields.bearerToken = slot.value;
    fields.hasStoredBearerToken = slot.hasStoredSecret;
    fields.bearerAction = slot.action;
    fields.nextBearer = slot.nextEntry;
  }
  return { ok: true, fields };
}

// Resolves remote auth and headers against a secret snapshot, rejecting unknown/renamed masked keys.
function resolveMaskedRemoteDraft(
  parsed: ParsedMcpJsonServer,
  snapshot: McpSecretSnapshot,
): MaskedMcpDraftParseResult {
  const { input } = parsed;
  if (input.transport.type === "stdio") {
    return { ok: false, errorCode: "validationJsonEntryInvalid" };
  }
  const authResolved = resolveMaskedRemoteAuth(
    input.name,
    input.transport.auth,
    snapshot,
  );
  if (!authResolved.ok) return authResolved;
  const { fields } = authResolved;

  const resolvedHeaders = resolveMaskedKeyValueRows({
    serverName: input.name,
    patches: input.transport.headers ?? [],
    priorByCanonical: snapshot.headerByLowerName,
    priorMetaByCanonical: snapshot.headerMetaByLowerName,
    canonicalize: (name) => name.toLowerCase(),
    rowPrefix: "hdr",
    unknownErrorCode: "validationJsonUnknownMaskedHeader",
  });
  if (!resolvedHeaders.ok) return resolvedHeaders;

  return {
    ok: true,
    draft: {
      ...createEmptyExternalMcpDraft(),
      name: input.name,
      enabled: input.enabled ?? true,
      transportKind: input.transport.type,
      url: input.transport.url,
      authKind: fields.authKind,
      bearerToken: fields.bearerToken,
      hasStoredBearerToken: fields.hasStoredBearerToken,
      bearerAction: fields.bearerAction,
      oauthClientId: fields.oauthClientId,
      oauthClientSecret: fields.oauthClientSecret,
      hasStoredOAuthClientSecret: fields.hasStoredOAuthClientSecret,
      oauthClientSecretAction: fields.oauthClientSecretAction,
      oauthScopes: fields.oauthScopes,
      headerRows: resolvedHeaders.rows,
    },
    snapshot: {
      envByUpperName: new Map(),
      headerByLowerName: resolvedHeaders.nextMap,
      envMetaByUpperName: new Map(),
      headerMetaByLowerName: resolvedHeaders.nextMetaMap,
      bearer: fields.nextBearer,
      oauthClientSecret: fields.nextOAuthClientSecret,
    },
  };
}

// Restores a single parsed server against a secret snapshot into an editable form draft.
function resolveSingleMaskedServer(
  parsed: ParsedMcpJsonServer,
  snapshot: McpSecretSnapshot,
): MaskedMcpDraftParseResult {
  const { input } = parsed;
  if (input.transport.type === "stdio") {
    const envResolved = resolveMaskedEnvRows(
      input.name,
      input.transport.env ?? [],
      snapshot,
    );
    if (!envResolved.ok) return envResolved;
    return {
      ok: true,
      draft: {
        ...createEmptyExternalMcpDraft(),
        name: input.name,
        enabled: input.enabled ?? true,
        transportKind: "stdio",
        command: input.transport.command,
        args: [...(input.transport.args ?? [])],
        envRows: envResolved.rows,
      },
      snapshot: {
        envByUpperName: envResolved.nextEnvMap,
        headerByLowerName: new Map(),
        envMetaByUpperName: envResolved.nextEnvMetaMap,
        headerMetaByLowerName: new Map(),
        bearer: null,
      },
    };
  }
  return resolveMaskedRemoteDraft(parsed, snapshot);
}

// Parses a JSON or smart-paste snippet into a single secret-safe form draft, validating masked keys.
export function parseMaskedMcpSnippetToDraft(params: {
  rawInput: string;
  snapshot: McpSecretSnapshot;
  defaultEnabled: boolean;
  singleServerOnly: boolean;
}): MaskedMcpDraftParseResult {
  const parsed = parseMcpJsonSnippet(params.rawInput, params.defaultEnabled);
  if (!parsed.ok) return parsed;
  if (params.singleServerOnly && parsed.servers.length !== 1) {
    return { ok: false, errorCode: "validationJsonSingleServerRequired" };
  }
  const first = parsed.servers[0];
  if (!first) {
    return { ok: false, errorCode: "validationJsonEmpty" };
  }
  return resolveSingleMaskedServer(first, params.snapshot);
}

// Resolves a create-mode snippet batch against a secret snapshot so masked secrets are restored or rejected.
export function resolveMaskedCreateBatch(params: {
  rawInput: string;
  snapshot: McpSecretSnapshot;
  defaultEnabled: boolean;
}): MaskedCreateBatchResult {
  const parsed = parseMcpJsonSnippet(params.rawInput, params.defaultEnabled);
  if (!parsed.ok) return parsed;

  const inputs: CreateExternalMcpServerInput[] = [];
  for (const server of parsed.servers) {
    const resolved = resolveSingleMaskedServer(
      server,
      parsed.servers.length === 1 ? params.snapshot : EMPTY_MCP_SECRET_SNAPSHOT,
    );
    if (!resolved.ok) return resolved;
    inputs.push(buildCreateExternalMcpInput(resolved.draft));
  }
  return { ok: true, inputs };
}
