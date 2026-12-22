/**
 * Pure helpers and ephemeral per-digest unread store for External MCP management UI
 * and the non-blocking Composer Extensions compact status popover.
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
  SecretFieldPatch,
  UpdateExternalMcpServerInput,
  WorkspaceExtensionsSnapshot,
} from "@pamu/contracts";
import { create } from "zustand";
import { upsertLruRecord } from "@/lib/utils";
import { appToast } from "@/state";

/** Maximum distinct workspace/root scopes retaining dismissed untrusted extension digests in memory. */
export const MAX_DISMISSED_EXTENSION_DIGESTS = 64;

/** Three-state secret field editing mode for sensitive env vars, headers, and Bearer tokens. */
export type SecretEditAction = "keep" | "set" | "clear";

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
  argsText: string;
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

/** Visual state computed for the compact non-blocking composer toolbar extensions button. */
export interface ComposerExtensionIndicator {
  tone: "untrusted" | "error" | "neutral";
  showUnreadDot: boolean;
  showErrorDot: boolean;
  untrustedCount: number;
  failedMcpCount: number;
  activeRulesCount: number;
  activeSkillsCount: number;
}

export interface ExtensionUnreadStoreState {
  dismissedDigestByScope: Record<string, string>;
  dismissedDigestOrder: string[];
  dismissUntrustedDigest: (scopeKey: string, digest: string) => void;
  isUntrustedDigestDismissed: (scopeKey: string, digest: string) => boolean;
  reset: () => void;
}

// Ephemeral bounded Zustand store tracking per-workspace dismissed `untrustedDigest` values so new `.mcp.json` edits re-surface the dot.
export const useExtensionUnreadStore = create<ExtensionUnreadStoreState>(
  (set, get) => ({
    dismissedDigestByScope: {},
    dismissedDigestOrder: [],
    dismissUntrustedDigest: (scopeKey, digest) => {
      if (!scopeKey || !digest) return;
      set((state) => {
        const next = upsertLruRecord(
          state.dismissedDigestByScope,
          state.dismissedDigestOrder,
          scopeKey,
          digest,
          null,
          MAX_DISMISSED_EXTENSION_DIGESTS,
        );
        return {
          dismissedDigestByScope: next.record,
          dismissedDigestOrder: next.order,
        };
      });
    },
    isUntrustedDigestDismissed: (scopeKey, digest) => {
      if (!scopeKey || !digest) return false;
      return get().dismissedDigestByScope[scopeKey] === digest;
    },
    reset: () => set({ dismissedDigestByScope: {}, dismissedDigestOrder: [] }),
  }),
);

// Creates a blank user external MCP form draft defaulting to local stdio transport.
export function createEmptyExternalMcpDraft(): ExternalMcpFormDraft {
  return {
    name: "",
    enabled: true,
    transportKind: "stdio",
    command: "",
    argsText: "",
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
      argsText: config.transport.args.join("\n"),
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
    argsText: "",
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

// Converts a row's three-state secret editing mode into the wire `SecretFieldPatch` payload.
function toSecretPatch(
  action: SecretEditAction,
  rawValue: string,
  hasStoredSecret: boolean,
): SecretFieldPatch {
  if (action === "clear") return { action: "clear" };
  if (action === "keep" && hasStoredSecret) return { action: "keep" };
  const trimmed = rawValue.trim();
  if (!trimmed && hasStoredSecret) return { action: "keep" };
  if (!trimmed) return { action: "clear" };
  return { action: "set", value: rawValue };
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
    const args = draft.argsText
      .split(/\r?\n/)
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
              secret: toSecretPatch(
                row.secretAction,
                row.value,
                row.hasStoredSecret,
              ),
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
            secret: toSecretPatch(
              row.secretAction,
              row.value,
              row.hasStoredSecret,
            ),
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
          token: toSecretPatch(
            draft.bearerAction,
            draft.bearerToken,
            draft.hasStoredBearerToken,
          ),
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

// Groups and filters external MCP servers across Pamu User, Workspace `.mcp.json`, and Provider Native sections.
export function groupMcpServers(
  servers: readonly McpServerState[],
  searchQuery: string,
): GroupedExternalMcpServers {
  const needle = searchQuery.trim().toLowerCase();
  const matches = (srv: McpServerState) => {
    if (!needle) return true;
    return (
      srv.name.toLowerCase().includes(needle) ||
      srv.sourceLabel.toLowerCase().includes(needle) ||
      (srv.sourcePath?.toLowerCase().includes(needle) ?? false)
    );
  };

  const userPamu: McpServerState[] = [];
  const workspaceDeclaration: McpServerState[] = [];
  const providerNative: McpServerState[] = [];

  for (const srv of servers) {
    if (!matches(srv)) continue;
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

// Computes the non-blocking badge tone and summary counts for the Composer Extensions toolbar button.
export function computeComposerExtensionIndicator(
  snapshot: WorkspaceExtensionsSnapshot,
  dismissedDigest: string | null | undefined,
): ComposerExtensionIndicator {
  const hasActiveUntrusted =
    snapshot.untrustedCount > 0 &&
    (!snapshot.untrustedDigest || dismissedDigest !== snapshot.untrustedDigest);
  const showErrorDot = snapshot.failedMcpCount > 0;
  const tone: ComposerExtensionIndicator["tone"] = hasActiveUntrusted
    ? "untrusted"
    : showErrorDot
      ? "error"
      : "neutral";

  const activeRulesCount = snapshot.rules.filter(
    (rule) => rule.effectiveness === "active",
  ).length;
  const activeSkillsCount = snapshot.skills.filter(
    (skill) => !skill.shadowedByWorkspace && !skill.disabledInWorkspace,
  ).length;

  return {
    tone,
    showUnreadDot: hasActiveUntrusted,
    showErrorDot,
    untrustedCount: snapshot.untrustedCount,
    failedMcpCount: snapshot.failedMcpCount,
    activeRulesCount,
    activeSkillsCount,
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
