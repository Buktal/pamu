/**
 * Black-box TDD tests for External MCP upgrades:
 * smart paste parsing (Claude/Codex CLI, bare URLs, shell start commands with line continuations
 * and leading KEY=VAL env vars), secret-safe bidirectional Form <-> JSON masking/restoration,
 * Remote Auth AppSelect compliance, attention-first stable sorting, and actionable failure advice.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type {
  ExternalMcpServerConfig,
  McpFailureDiagnostic,
  McpServerState,
} from "@pamu/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { resetAppStateForTests } from "#test/support/resetAppState";
import { Dialog } from "@/components/ui/dialog";
import {
  buildCreateExternalMcpInput,
  buildUpdateExternalMcpInput,
  createEmptyExternalMcpDraft,
  draftFromExternalMcpConfig,
  EMPTY_MCP_SECRET_SNAPSHOT,
  ExternalMcpFormDialogBody,
  ExternalMcpRow,
  groupMcpServers,
  MCP_MASKED_SECRET_SENTINEL,
  McpFailureDiagnosticBody,
  parseMaskedMcpSnippetToDraft,
  parseMcpJsonSnippet,
  serializeMcpDraftToMaskedJson,
} from "@/features/extensions/mcp";
import { formatMcpJsonPasteError } from "@/features/extensions/mcp/ExternalMcpJsonPasteFields";
import { resolveMaskedCreateBatch } from "@/features/extensions/mcp/paste";
import i18n from "@/i18n";

afterEach(async () => {
  resetAppStateForTests();
  await i18n.changeLanguage("zh-CN");
});

function renderHtml(node: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>{node}</I18nextProvider>,
  );
}

function makeServer(
  overrides: Partial<McpServerState> & Pick<McpServerState, "id" | "name">,
): McpServerState {
  return {
    source: "user_pamu",
    sourceLabel: "Pamu User",
    sourcePath: null,
    transportKind: "stdio",
    enabled: true,
    status: "connected",
    conflictState: "none",
    toolCount: 2,
    tools: [],
    lastDiagnostic: null,
    oauthStatus: null,
    nativeImportPreview: null,
    ...overrides,
  };
}

describe("External MCP smart paste parsing (CLI, bare URLs, shell commands)", () => {
  test("parses claude mcp add for stdio (with and without --) and remote HTTP/SSE with env and headers", () => {
    const syntheticGhToken = "ghp_synthetic_test_token";
    const stdioDash = parseMcpJsonSnippet(
      `claude mcp add --scope user github -e GITHUB_TOKEN=${syntheticGhToken} -e LOG_LEVEL=debug -- npx -y @modelcontextprotocol/server-github`,
    );
    expect(stdioDash.ok).toBe(true);
    if (!stdioDash.ok) return;
    expect(stdioDash.servers).toHaveLength(1);
    const gh = stdioDash.servers[0];
    expect(gh?.input.name).toBe("github");
    expect(gh?.transportKind).toBe("stdio");
    expect(gh?.sensitiveFieldCount).toBe(1);
    expect(gh?.input.transport).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: [
        {
          name: "GITHUB_TOKEN",
          sensitive: true,
          value: null,
          secret: { action: "set", value: syntheticGhToken },
        },
        {
          name: "LOG_LEVEL",
          sensitive: false,
          value: "debug",
          secret: null,
        },
      ],
    });

    const stdioPlain = parseMcpJsonSnippet(
      "claude mcp add filesystem npx -y @modelcontextprotocol/server-filesystem /tmp/work",
    );
    expect(stdioPlain.ok).toBe(true);
    if (stdioPlain.ok) {
      expect(stdioPlain.servers[0]?.input).toEqual({
        name: "filesystem",
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@modelcontextprotocol/server-filesystem", "/tmp/work"],
          env: [],
        },
      });
    }

    const remoteHttp = parseMcpJsonSnippet(
      'claude mcp add --transport http notion https://mcp.notion.com/mcp -H "Authorization: Bearer sk-ant-1234567890abcdef" --header "X-Workspace: eng"',
    );
    expect(remoteHttp.ok).toBe(true);
    if (remoteHttp.ok) {
      expect(remoteHttp.servers[0]?.transportKind).toBe("streamable_http");
      expect(remoteHttp.servers[0]?.sensitiveFieldCount).toBe(1);
      expect(remoteHttp.servers[0]?.input).toEqual({
        name: "notion",
        enabled: true,
        transport: {
          type: "streamable_http",
          url: "https://mcp.notion.com/mcp",
          auth: {
            kind: "bearer",
            token: { action: "set", value: "sk-ant-1234567890abcdef" },
          },
          headers: [
            {
              name: "X-Workspace",
              sensitive: false,
              value: "eng",
              secret: null,
            },
          ],
        },
      });
    }

    const remoteSse = parseMcpJsonSnippet(
      "claude mcp add -t sse linear https://mcp.linear.app/sse",
    );
    expect(remoteSse.ok).toBe(true);
    if (remoteSse.ok) {
      expect(remoteSse.servers[0]?.transportKind).toBe("sse");
      expect(remoteSse.servers[0]?.input.transport).toEqual({
        type: "sse",
        url: "https://mcp.linear.app/sse",
        auth: { kind: "none" },
        headers: [],
      });
    }
  });

  test("parses claude mcp add-json for stdio and remote payloads", () => {
    const remote = parseMcpJsonSnippet(
      `claude mcp add-json --scope user weather '{"type":"http","url":"https://api.weather.example/mcp","headers":{"Authorization":"Bearer tok_live_1234567890","X-Api-Key":"secret-key-val"}}'`,
    );
    expect(remote.ok).toBe(true);
    if (!remote.ok) return;
    expect(remote.servers).toHaveLength(1);
    expect(remote.servers[0]?.input.name).toBe("weather");
    expect(remote.servers[0]?.transportKind).toBe("streamable_http");
    expect(remote.servers[0]?.sensitiveFieldCount).toBe(2);

    const stdio = parseMcpJsonSnippet(
      `claude mcp add-json local-db '{"command":"uvx","args":["mcp-server-sqlite","--db","app.db"],"env":{"DB_PASSWORD":"hunter2password"}}'`,
    );
    expect(stdio.ok).toBe(true);
    if (stdio.ok) {
      expect(stdio.servers[0]?.input.name).toBe("local-db");
      expect(stdio.servers[0]?.transportKind).toBe("stdio");
      expect(stdio.servers[0]?.sensitiveFieldCount).toBe(1);
    }
  });

  test("parses codex mcp add for stdio with --env and remote --url with --bearer-token-env-var", () => {
    const syntheticProjToken = "sk-proj-synthetic_test_token";
    const stdio = parseMcpJsonSnippet(
      `codex mcp add context7 --env CONTEXT7_API_KEY=${syntheticProjToken} -- npx -y @upstash/context7-mcp`,
    );
    expect(stdio.ok).toBe(true);
    if (stdio.ok) {
      expect(stdio.servers[0]?.input).toEqual({
        name: "context7",
        enabled: true,
        transport: {
          type: "stdio",
          command: "npx",
          args: ["-y", "@upstash/context7-mcp"],
          env: [
            {
              name: "CONTEXT7_API_KEY",
              sensitive: true,
              value: null,
              secret: { action: "set", value: syntheticProjToken },
            },
          ],
        },
      });
    }

    const envRef = `${String.fromCharCode(36)}{env:LINEAR_API_TOKEN}`;
    const remote = parseMcpJsonSnippet(
      "codex mcp add linear --url https://mcp.linear.app/mcp --bearer-token-env-var LINEAR_API_TOKEN",
    );
    expect(remote.ok).toBe(true);
    if (remote.ok) {
      expect(remote.servers[0]?.input).toEqual({
        name: "linear",
        enabled: true,
        transport: {
          type: "streamable_http",
          url: "https://mcp.linear.app/mcp",
          auth: { kind: "custom_headers" },
          headers: [
            {
              name: "Authorization",
              sensitive: false,
              value: `Bearer ${envRef}`,
              secret: null,
            },
          ],
        },
      });
    }
  });

  test("parses bare HTTP(S) URLs and rejects unsupported URL schemes", () => {
    const httpUrl = parseMcpJsonSnippet("https://mcp.notion.com/mcp");
    expect(httpUrl.ok).toBe(true);
    if (httpUrl.ok) {
      expect(httpUrl.servers[0]?.input).toEqual({
        name: "notion",
        enabled: true,
        transport: {
          type: "streamable_http",
          url: "https://mcp.notion.com/mcp",
          auth: { kind: "none" },
          headers: [],
        },
      });
    }

    const sseUrl = parseMcpJsonSnippet("https://mcp.linear.app/sse");
    expect(sseUrl.ok).toBe(true);
    if (sseUrl.ok) {
      expect(sseUrl.servers[0]?.transportKind).toBe("sse");
      expect(sseUrl.servers[0]?.input.name).toBe("linear");
    }

    const badScheme = parseMcpJsonSnippet("ftp://files.example.com/mcp");
    expect(badScheme.ok).toBe(false);
  });

  test("parses shell start commands with line continuations and leading KEY=VAL env vars while rejecting random text", () => {
    const syntheticGhToken = "ghp_synthetic_test_token";
    const multiline = [
      `$ GITHUB_TOKEN=${syntheticGhToken} \\`,
      '  EXTRA_LABEL="hello world" \\',
      "  npx -y @modelcontextprotocol/server-github --stdio",
    ].join("\n");

    const parsed = parseMcpJsonSnippet(multiline);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.servers).toHaveLength(1);
    const srv = parsed.servers[0];
    expect(srv?.input.name).toBe("github");
    expect(srv?.sensitiveFieldCount).toBe(1);
    expect(srv?.input.transport).toEqual({
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github", "--stdio"],
      env: [
        {
          name: "GITHUB_TOKEN",
          sensitive: true,
          value: null,
          secret: { action: "set", value: syntheticGhToken },
        },
        {
          name: "EXTRA_LABEL",
          sensitive: false,
          value: "hello world",
          secret: null,
        },
      ],
    });

    // Convert pasted snippet into a form draft for one-click fill preserving secret classification.
    const draftRes = parseMaskedMcpSnippetToDraft({
      rawInput: multiline,
      snapshot: EMPTY_MCP_SECRET_SNAPSHOT,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(draftRes.ok).toBe(true);
    if (!draftRes.ok) return;
    const { draft } = draftRes;
    expect(draft.name).toBe("github");
    expect(draft.command).toBe("npx");
    expect(draft.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-github",
      "--stdio",
    ]);
    expect(
      draft.envRows.find((r) => r.name === "GITHUB_TOKEN")?.sensitive,
    ).toBe(true);
    expect(draft.envRows.find((r) => r.name === "EXTRA_LABEL")?.sensitive).toBe(
      false,
    );

    // Windows caret line continuation and `env` prefix are also supported.
    const winCaret = [
      "env SERVICE_HOST=internal.local ^",
      "  uvx mcp-server-fetch --ignore-robots-txt",
    ].join("\r\n");
    const winParsed = parseMcpJsonSnippet(winCaret);
    expect(winParsed.ok).toBe(true);
    if (winParsed.ok) {
      expect(winParsed.servers[0]?.input).toEqual({
        name: "fetch",
        enabled: true,
        transport: {
          type: "stdio",
          command: "uvx",
          args: ["mcp-server-fetch", "--ignore-robots-txt"],
          env: [
            {
              name: "SERVICE_HOST",
              sensitive: false,
              value: "internal.local",
              secret: null,
            },
          ],
        },
      });
    }

    // Random non-command prose is rejected instead of accepted as a command.
    expect(parseMcpJsonSnippet("hello world random text")).toEqual({
      ok: false,
      errorCode: "validationJsonInvalid",
    });
  });
});

describe("Secret-safe Form <-> JSON bidirectional conversion", () => {
  const storedRemoteConfig: ExternalMcpServerConfig = {
    id: "remote-1",
    name: "Linear",
    enabled: true,
    transport: {
      type: "streamable_http",
      url: "https://mcp.linear.app/mcp",
      auth: { kind: "bearer", tokenSecretRef: "sec_bearer_123" },
      headers: [
        {
          name: "X-Workspace-Key",
          sensitive: true,
          value: null,
          secretRef: "sec_hdr_456",
        },
        {
          name: "X-Client",
          sensitive: false,
          value: "pamu",
          secretRef: null,
        },
      ],
    },
  };

  const storedStdioConfig: ExternalMcpServerConfig = {
    id: "stdio-1",
    name: "github",
    enabled: true,
    transport: {
      type: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-github"],
      env: [
        {
          name: "GITHUB_TOKEN",
          sensitive: true,
          value: null,
          secretRef: "sec_gh_789",
        },
        {
          name: "LOG_LEVEL",
          sensitive: false,
          value: "info",
          secretRef: null,
        },
      ],
    },
  };

  test("masks existing secrets in JSON view and restores them untouched on round-trip", () => {
    const initialDraft = draftFromExternalMcpConfig(storedRemoteConfig);
    const { json, snapshot } = serializeMcpDraftToMaskedJson(initialDraft);

    expect(json).not.toContain("sec_bearer_123");
    expect(json).not.toContain("sec_hdr_456");
    expect(json).toContain(`Bearer ${MCP_MASKED_SECRET_SENTINEL}`);
    expect(json).toContain(MCP_MASKED_SECRET_SENTINEL);
    expect(json).toContain("pamu");

    // Edit a non-secret field in JSON and parse back.
    const editedJson = json.replace(
      "https://mcp.linear.app/mcp",
      "https://mcp.linear.app/v2/mcp",
    );
    const parsed = parseMaskedMcpSnippetToDraft({
      rawInput: editedJson,
      snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const updatePayload = buildUpdateExternalMcpInput("remote-1", parsed.draft);
    expect(updatePayload.transport?.type).toBe("streamable_http");
    if (updatePayload.transport?.type === "streamable_http") {
      expect(updatePayload.transport.url).toBe("https://mcp.linear.app/v2/mcp");
      expect(updatePayload.transport.auth).toEqual({
        kind: "bearer",
        token: { action: "keep" },
      });
      const secretHeader = updatePayload.transport.headers?.find(
        (h) => h.name === "X-Workspace-Key",
      );
      expect(secretHeader?.secret).toEqual({ action: "keep" });
      const plainHeader = updatePayload.transport.headers?.find(
        (h) => h.name === "X-Client",
      );
      expect(plainHeader?.value).toBe("pamu");
    }
  });

  test("rejects renamed or newly added masked env/header keys with explicit validation errors", () => {
    const stdioDraft = draftFromExternalMcpConfig(storedStdioConfig);
    const { json: stdioJson, snapshot: stdioSnap } =
      serializeMcpDraftToMaskedJson(stdioDraft);

    // Rename masked env key GITHUB_TOKEN -> GH_TOKEN while leaving mask intact.
    const renamedEnvJson = stdioJson.replace("GITHUB_TOKEN", "GH_TOKEN");
    const renamedEnvResult = parseMaskedMcpSnippetToDraft({
      rawInput: renamedEnvJson,
      snapshot: stdioSnap,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(renamedEnvResult).toEqual({
      ok: false,
      errorCode: "validationJsonUnknownMaskedEnv",
      serverName: "github",
      envName: "GH_TOKEN",
    });

    // Newly added masked header key without an existing snapshot entry is rejected.
    const unknownHeaderResult = parseMaskedMcpSnippetToDraft({
      rawInput: JSON.stringify({
        mcpServers: {
          remote: {
            url: "https://mcp.example.com/mcp",
            headers: {
              "X-Brand-New-Key": MCP_MASKED_SECRET_SENTINEL,
            },
          },
        },
      }),
      snapshot: EMPTY_MCP_SECRET_SNAPSHOT,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(unknownHeaderResult).toEqual({
      ok: false,
      errorCode: "validationJsonUnknownMaskedHeader",
      serverName: "remote",
      headerName: "X-Brand-New-Key",
    });

    // Unknown masked Bearer token is also rejected explicitly.
    const unknownBearerResult = parseMaskedMcpSnippetToDraft({
      rawInput: JSON.stringify({
        mcpServers: {
          remote: {
            url: "https://mcp.example.com/mcp",
            headers: {
              Authorization: `Bearer ${MCP_MASKED_SECRET_SENTINEL}`,
            },
          },
        },
      }),
      snapshot: EMPTY_MCP_SECRET_SNAPSHOT,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(unknownBearerResult).toEqual({
      ok: false,
      errorCode: "validationJsonUnknownMaskedHeader",
      serverName: "remote",
      headerName: "Authorization",
    });

    // Error formatter produces localized non-key text for new masked error codes.
    const formatted = formatMcpJsonPasteError(
      {
        ok: false,
        errorCode: "validationJsonUnknownMaskedEnv",
        serverName: "github",
        envName: "GH_TOKEN",
      },
      i18n.t,
    );
    expect(formatted).toContain("GH_TOKEN");
    expect(formatted).not.toContain("validationJsonUnknownMaskedEnv");
  });

  test("rejects multi-server JSON in edit mode (singleServerOnly=true) and protects masked secrets in create batch", () => {
    const result = parseMaskedMcpSnippetToDraft({
      rawInput: JSON.stringify({
        mcpServers: {
          one: { command: "npx", args: ["a"] },
          two: { command: "npx", args: ["b"] },
        },
      }),
      snapshot: EMPTY_MCP_SECRET_SNAPSHOT,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(result).toEqual({
      ok: false,
      errorCode: "validationJsonSingleServerRequired",
    });

    // Newly typed secret in Create Form -> JSON -> Create directly restores the real secret.
    const createDraft = {
      ...createEmptyExternalMcpDraft(),
      name: "custom-api",
      transportKind: "streamable_http" as const,
      url: "https://mcp.example.com/api",
      authKind: "bearer" as const,
      bearerToken: "tok-entered-in-form",
      bearerAction: "set" as const,
    };
    const { json, snapshot } = serializeMcpDraftToMaskedJson(createDraft);
    expect(json).not.toContain("tok-entered-in-form");
    expect(json).toContain(`Bearer ${MCP_MASKED_SECRET_SENTINEL}`);

    const batchOk = resolveMaskedCreateBatch({
      rawInput: json,
      snapshot,
      defaultEnabled: true,
    });
    expect(batchOk.ok).toBe(true);
    if (batchOk.ok) {
      expect(batchOk.inputs[0]?.transport).toEqual({
        type: "streamable_http",
        url: "https://mcp.example.com/api",
        auth: {
          kind: "bearer",
          token: { action: "set", value: "tok-entered-in-form" },
        },
        headers: [],
      });
    }

    // Pasting raw sentinel bullets without a matching snapshot key fails in create batch too.
    const batchRejected = resolveMaskedCreateBatch({
      rawInput: json,
      snapshot: EMPTY_MCP_SECRET_SNAPSHOT,
      defaultEnabled: true,
    });
    expect(batchRejected).toEqual({
      ok: false,
      errorCode: "validationJsonUnknownMaskedHeader",
      serverName: "custom-api",
      headerName: "Authorization",
    });
  });
});

describe("Remote Auth AppSelect & Form <-> JSON toggle rendering", () => {
  test("renders Remote Auth as AppSelect combobox instead of SegmentedControl and shows mode toggle with masked JSON in edit mode", () => {
    const remoteHtml = renderHtml(
      <Dialog open>
        <ExternalMcpFormDialogBody
          mode="create"
          initialDraft={{
            ...createEmptyExternalMcpDraft(),
            transportKind: "streamable_http",
            url: "https://mcp.example.com/mcp",
          }}
          onCancel={() => {}}
        />
      </Dialog>,
    );
    const authTrigger =
      remoteHtml.match(/<button[^>]*data-testid="mcp-form-auth"[^>]*>/)?.[0] ??
      "";
    expect(authTrigger).toContain('role="combobox"');

    // Edit mode now exposes the secret-safe Form <-> JSON toggle and masks stored secrets in JSON view.
    const editJsonHtml = renderHtml(
      <Dialog open>
        <ExternalMcpFormDialogBody
          mode="edit"
          initialInputMode="json"
          editingServerId="remote-1"
          initialDraft={draftFromExternalMcpConfig({
            id: "remote-1",
            name: "Linear",
            enabled: true,
            transport: {
              type: "streamable_http",
              url: "https://mcp.linear.app/mcp",
              auth: { kind: "bearer", tokenSecretRef: "sec_bearer_123" },
              headers: [],
            },
          })}
          onCancel={() => {}}
        />
      </Dialog>,
    );
    expect(editJsonHtml).toContain('data-testid="mcp-form-input-mode"');
    expect(editJsonHtml).toContain('data-testid="mcp-form-json"');
    expect(editJsonHtml).toContain(MCP_MASKED_SECRET_SENTINEL);
    expect(editJsonHtml).not.toContain("sec_bearer_123");
  });
});

describe("Attention-first stable sorting and actionable failure advice popover", () => {
  test("pins needs-auth and failed servers to top stably without duplicating sections", () => {
    const authDiag: McpFailureDiagnostic = {
      kind: "http_unauthorized",
      failedStage: "transport_connect",
      errorId: "MCP-AUTH01",
      summary: "HTTP 401 Unauthorized",
      missingEnvVars: [],
      stderrTail: null,
    };
    const timeoutDiag: McpFailureDiagnostic = {
      kind: "timeout",
      failedStage: "mcp_initialize",
      errorId: "MCP-TIME01",
      summary: "Handshake timed out",
      missingEnvVars: [],
      stderrTail: null,
    };
    const spawnDiag: McpFailureDiagnostic = {
      kind: "command_not_found",
      failedStage: "process_spawn",
      errorId: "MCP-CMD01",
      summary: "Command not found",
      missingEnvVars: [],
      stderrTail: null,
    };

    const servers: McpServerState[] = [
      makeServer({ id: "u-healthy-1", name: "alpha", status: "connected" }),
      makeServer({
        id: "u-fail-1",
        name: "beta",
        status: "failed",
        lastDiagnostic: timeoutDiag,
      }),
      makeServer({ id: "u-healthy-2", name: "gamma", status: "disconnected" }),
      makeServer({
        id: "u-auth-1",
        name: "delta",
        status: "failed",
        lastDiagnostic: authDiag,
      }),
      makeServer({
        id: "u-fail-2",
        name: "epsilon",
        status: "failed",
        lastDiagnostic: spawnDiag,
      }),
      makeServer({
        id: "u-disabled",
        name: "zeta",
        status: "disabled",
        enabled: false,
      }),
    ];

    const grouped = groupMcpServers(servers, "");
    expect(grouped.userPamu.map((s) => s.id)).toEqual([
      "u-auth-1",
      "u-fail-1",
      "u-fail-2",
      "u-healthy-1",
      "u-healthy-2",
      "u-disabled",
    ]);
    expect(grouped.workspaceDeclaration).toHaveLength(0);
    expect(grouped.providerNative).toHaveLength(0);
  });

  test("renders actionable Edit and Retry controls inside McpFailureDiagnosticBody and hides diagnostics on healthy rows", () => {
    const diagnostic: McpFailureDiagnostic = {
      kind: "http_unauthorized",
      failedStage: "transport_connect",
      errorId: "MCP-AUTH99",
      summary: "HTTP 401 Unauthorized",
      missingEnvVars: [],
      stderrTail: "401 unauthorized [REDACTED]",
    };

    const popoverHtml = renderHtml(
      <McpFailureDiagnosticBody
        diagnostic={diagnostic}
        copied={false}
        onCopyStderr={() => {}}
        onEdit={() => {}}
        onRetry={() => {}}
      />,
    );
    expect(popoverHtml).toContain('data-testid="mcp-failure-diagnostic-body"');
    expect(popoverHtml).toContain('data-testid="mcp-diagnostic-action-edit"');
    expect(popoverHtml).toContain('data-testid="mcp-diagnostic-action-retry"');
    expect(popoverHtml).toContain('data-testid="mcp-diagnostic-copy-stderr"');

    const healthyRowHtml = renderHtml(
      <ExternalMcpRow
        server={makeServer({ id: "ok-1", name: "ok", status: "connected" })}
      />,
    );
    expect(healthyRowHtml).not.toContain(
      'data-testid="mcp-inline-failure-row"',
    );
    expect(healthyRowHtml).not.toContain(
      'data-testid="mcp-diagnostic-trigger"',
    );
  });
});

describe("External MCP OAuth inline sign-in/sign-out & zero healthy-state noise", () => {
  test("shows inline Sign in / Sign in again / Cancel only when attention is needed and hides inline controls when signed in", () => {
    const signedOutHtml = renderHtml(
      <ExternalMcpRow
        server={makeServer({
          id: "oauth-1",
          name: "Notion",
          transportKind: "streamable_http",
          status: "disconnected",
          oauthStatus: "signed_out",
        })}
        onOAuthSignIn={() => {}}
        onOAuthCancelSignIn={() => {}}
        onOAuthSignOut={() => {}}
      />,
    );
    expect(signedOutHtml).toContain(
      'data-testid="mcp-oauth-signin-btn-oauth-1"',
    );
    expect(signedOutHtml).toContain("登录");

    const expiredHtml = renderHtml(
      <ExternalMcpRow
        server={makeServer({
          id: "oauth-2",
          name: "Linear",
          transportKind: "streamable_http",
          status: "failed",
          oauthStatus: "expired",
        })}
        onOAuthSignIn={() => {}}
        onOAuthCancelSignIn={() => {}}
        onOAuthSignOut={() => {}}
      />,
    );
    expect(expiredHtml).toContain('data-testid="mcp-oauth-signin-btn-oauth-2"');
    expect(expiredHtml).toContain("重新登录");

    const signingInHtml = renderHtml(
      <ExternalMcpRow
        server={makeServer({
          id: "oauth-3",
          name: "GitHub",
          transportKind: "streamable_http",
          status: "connecting",
          oauthStatus: "signing_in",
        })}
        onOAuthSignIn={() => {}}
        onOAuthCancelSignIn={() => {}}
        onOAuthSignOut={() => {}}
      />,
    );
    expect(signingInHtml).toContain(
      'data-testid="mcp-oauth-cancel-btn-oauth-3"',
    );
    expect(signingInHtml).toContain("取消登录");

    // Healthy signed-in row must have zero inline OAuth buttons or noisy badges.
    const signedInHtml = renderHtml(
      <ExternalMcpRow
        server={makeServer({
          id: "oauth-4",
          name: "Figma",
          transportKind: "streamable_http",
          status: "connected",
          oauthStatus: "signed_in",
        })}
        onOAuthSignIn={() => {}}
        onOAuthCancelSignIn={() => {}}
        onOAuthSignOut={() => {}}
      />,
    );
    expect(signedInHtml).not.toContain(
      'data-testid="mcp-oauth-signin-btn-oauth-4"',
    );
    expect(signedInHtml).not.toContain(
      'data-testid="mcp-oauth-cancel-btn-oauth-4"',
    );
  });

  test("pins signed_out and expired OAuth servers to the top and preserves OAuth config across masked Form <-> JSON round-trips", () => {
    const grouped = groupMcpServers(
      [
        makeServer({
          id: "healthy",
          name: "Alpha",
          status: "connected",
          oauthStatus: "signed_in",
        }),
        makeServer({
          id: "needs-login",
          name: "Beta",
          status: "disconnected",
          oauthStatus: "signed_out",
        }),
        makeServer({
          id: "expired-login",
          name: "Gamma",
          status: "disconnected",
          oauthStatus: "expired",
        }),
      ],
      "",
    );
    expect(grouped.userPamu.map((s) => s.id)).toEqual([
      "needs-login",
      "expired-login",
      "healthy",
    ]);

    const draft = draftFromExternalMcpConfig({
      id: "oauth-srv",
      name: "OAuth MCP",
      enabled: true,
      transport: {
        type: "streamable_http",
        url: "https://mcp.example.com/mcp",
        headers: [],
        auth: {
          kind: "oauth",
          clientId: "cid-123",
          clientSecretRef: "sec_oauth_client_1",
          scopes: ["mcp:read", "mcp:write"],
          credentialsSecretRef: null,
        },
      },
    });
    const { json, snapshot } = serializeMcpDraftToMaskedJson(draft);
    expect(json).toContain('"kind": "oauth"');
    expect(json).toContain('"clientId": "cid-123"');
    expect(json).toContain(MCP_MASKED_SECRET_SENTINEL);
    expect(json).not.toContain("sec_oauth_client_1");

    const parsed = parseMaskedMcpSnippetToDraft({
      rawInput: json,
      snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.draft.authKind).toBe("oauth");
      expect(parsed.draft.oauthClientId).toBe("cid-123");
      expect(parsed.draft.oauthScopes).toBe("mcp:read mcp:write");
      expect(parsed.draft.hasStoredOAuthClientSecret).toBe(true);
      expect(parsed.draft.oauthClientSecretAction).toBe("keep");
    }
  });

  test("preserves prior sensitivity on custom-named masked keys and rejects SSE + OAuth", () => {
    // 1. Custom-named sensitive env & header keys stay `sensitive: true` when replaced in JSON mode.
    const customStdio = draftFromExternalMcpConfig({
      id: "custom-sens-stdio",
      name: "Custom Sens",
      enabled: true,
      transport: {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: [
          {
            name: "CUSTOM_ACCOUNT_ID",
            sensitive: true,
            value: null,
            secretRef: "sec_custom_1",
          },
        ],
      },
    });
    const { json: stdioJson, snapshot: stdioSnap } =
      serializeMcpDraftToMaskedJson(customStdio);
    const updatedStdio = parseMaskedMcpSnippetToDraft({
      rawInput: stdioJson.replace(MCP_MASKED_SECRET_SENTINEL, "acct-new-42"),
      snapshot: stdioSnap,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(updatedStdio.ok).toBe(true);
    if (updatedStdio.ok) {
      expect(updatedStdio.draft.envRows[0]?.sensitive).toBe(true);
      expect(updatedStdio.draft.envRows[0]?.secretAction).toBe("set");
      expect(updatedStdio.draft.envRows[0]?.value).toBe("acct-new-42");
    }

    // 2. Legacy SSE + OAuth is rejected explicitly in JSON/paste parser.
    const sseOAuth = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          legacy: {
            type: "sse",
            url: "https://mcp.example.com/sse",
            auth: { kind: "oauth" },
          },
        },
      }),
    );
    expect(sseOAuth).toEqual({
      ok: false,
      errorCode: "validationJsonSseOAuthUnsupported",
      serverName: "legacy",
    });

    // 3. OAuth `sensitiveFieldCount` reflects `clientSecret` rather than ignored headers.
    const oauthParsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          linear: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            auth: { kind: "oauth", clientId: "cid", clientSecret: "sec-123" },
          },
        },
      }),
    );
    expect(oauthParsed.ok).toBe(true);
    if (oauthParsed.ok) {
      expect(oauthParsed.servers[0]?.sensitiveFieldCount).toBe(1);
    }

    // 4. Clearing a stored masked env var or header to "" in JSON sets secretAction = "clear".
    const clearedStdio = parseMaskedMcpSnippetToDraft({
      rawInput: stdioJson.replace(MCP_MASKED_SECRET_SENTINEL, ""),
      snapshot: stdioSnap,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(clearedStdio.ok).toBe(true);
    if (clearedStdio.ok) {
      expect(clearedStdio.draft.envRows[0]?.sensitive).toBe(true);
      expect(clearedStdio.draft.envRows[0]?.secretAction).toBe("clear");
      expect(clearedStdio.draft.envRows[0]?.value).toBe("");
    }

    const customRemote = draftFromExternalMcpConfig({
      id: "remote-clear",
      name: "remote-clear",
      enabled: true,
      transport: {
        type: "streamable_http",
        url: "https://mcp.example.com/mcp",
        auth: { kind: "custom_headers" },
        headers: [
          {
            name: "X-Api-Key",
            sensitive: true,
            value: null,
            secretRef: "sec_hdr_1",
          },
        ],
      },
    });
    const { json: remoteJson, snapshot: remoteSnap } =
      serializeMcpDraftToMaskedJson(customRemote);
    const clearedRemote = parseMaskedMcpSnippetToDraft({
      rawInput: remoteJson.replace(MCP_MASKED_SECRET_SENTINEL, ""),
      snapshot: remoteSnap,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(clearedRemote.ok).toBe(true);
    if (clearedRemote.ok) {
      expect(clearedRemote.draft.headerRows[0]?.sensitive).toBe(true);
      expect(clearedRemote.draft.headerRows[0]?.secretAction).toBe("clear");
      expect(clearedRemote.draft.headerRows[0]?.value).toBe("");
    }

    // 5. `claude mcp add --client-id <id>` configures OAuth when no explicit auth is present.
    const cliOAuth = parseMcpJsonSnippet(
      "claude mcp add --transport http --client-id my-oauth-client linear https://mcp.linear.app/mcp",
    );
    expect(cliOAuth.ok).toBe(true);
    if (cliOAuth.ok) {
      expect(cliOAuth.servers[0]?.input.transport).toMatchObject({
        type: "streamable_http",
        url: "https://mcp.linear.app/mcp",
        auth: {
          kind: "oauth",
          clientId: "my-oauth-client",
        },
      });
    }
  });

  test("allows custom non-Authorization headers on OAuth and none remote MCP across UI, submit, JSON, and CLI --client-id + -H", () => {
    // 1. UI renders the custom headers editor for both `oauth` and `none` auth modes.
    for (const authKind of ["oauth", "none"] as const) {
      const html = renderHtml(
        <Dialog open>
          <ExternalMcpFormDialogBody
            mode="create"
            initialDraft={{
              ...createEmptyExternalMcpDraft(),
              name: `srv-${authKind}`,
              transportKind: "streamable_http",
              url: "https://mcp.example.com/mcp",
              authKind,
              headerRows: [
                {
                  rowId: "hdr-1",
                  name: "X-Tenant",
                  sensitive: false,
                  value: "acme",
                  hasStoredSecret: false,
                  secretAction: "set",
                },
              ],
            }}
            onCancel={() => {}}
          />
        </Dialog>,
      );
      expect(html).toContain('data-testid="mcp-header-row-X-Tenant"');
    }

    // 2. Submit builders preserve custom headers for both `oauth` and `none`.
    const oauthInput = buildCreateExternalMcpInput({
      ...createEmptyExternalMcpDraft(),
      name: "oauth-with-headers",
      transportKind: "streamable_http",
      url: "https://mcp.example.com/mcp",
      authKind: "oauth",
      oauthClientId: "cid-1",
      headerRows: [
        {
          rowId: "h1",
          name: "X-Tenant",
          sensitive: false,
          value: "acme",
          hasStoredSecret: false,
          secretAction: "set",
        },
        {
          rowId: "h2",
          name: "X-Tenant-Secret",
          sensitive: true,
          value: "top-secret-header",
          hasStoredSecret: false,
          secretAction: "set",
        },
      ],
    });
    expect(oauthInput.transport.type).toBe("streamable_http");
    if (oauthInput.transport.type === "streamable_http") {
      expect(oauthInput.transport.auth).toMatchObject({
        kind: "oauth",
        clientId: "cid-1",
      });
      expect(oauthInput.transport.headers).toEqual([
        {
          name: "X-Tenant",
          sensitive: false,
          value: "acme",
          secret: { action: "clear" },
        },
        {
          name: "X-Tenant-Secret",
          sensitive: true,
          value: null,
          secret: { action: "set", value: "top-secret-header" },
        },
      ]);
    }

    const noneInput = buildCreateExternalMcpInput({
      ...createEmptyExternalMcpDraft(),
      name: "none-with-headers",
      transportKind: "streamable_http",
      url: "https://mcp.example.com/mcp",
      authKind: "none",
      headerRows: [
        {
          rowId: "h1",
          name: "X-Region",
          sensitive: false,
          value: "us-east",
          hasStoredSecret: false,
          secretAction: "set",
        },
      ],
    });
    expect(noneInput.transport.type).toBe("streamable_http");
    if (noneInput.transport.type === "streamable_http") {
      expect(noneInput.transport.auth).toEqual({ kind: "none" });
      expect(noneInput.transport.headers).toEqual([
        {
          name: "X-Region",
          sensitive: false,
          value: "us-east",
          secret: { action: "clear" },
        },
      ]);
    }

    // 3. JSON parse of OAuth + custom headers keeps non-Authorization headers and counts all sensitive fields.
    const oauthJsonParsed = parseMcpJsonSnippet(
      JSON.stringify({
        mcpServers: {
          linear: {
            type: "http",
            url: "https://mcp.linear.app/mcp",
            auth: { kind: "oauth", clientId: "cid", clientSecret: "sec-123" },
            headers: {
              "X-Tenant": "acme",
              "X-Api-Key": "hdr-secret-999",
            },
          },
        },
      }),
    );
    expect(oauthJsonParsed.ok).toBe(true);
    if (oauthJsonParsed.ok) {
      expect(oauthJsonParsed.servers[0]?.sensitiveFieldCount).toBe(2);
      expect(oauthJsonParsed.servers[0]?.input.transport).toEqual({
        type: "streamable_http",
        url: "https://mcp.linear.app/mcp",
        auth: {
          kind: "oauth",
          clientId: "cid",
          clientSecret: { action: "set", value: "sec-123" },
          scopes: [],
        },
        headers: [
          { name: "X-Tenant", sensitive: false, value: "acme", secret: null },
          {
            name: "X-Api-Key",
            sensitive: true,
            value: null,
            secret: { action: "set", value: "hdr-secret-999" },
          },
        ],
      });
    }

    // 4. Form <-> JSON round-trip preserves `oauth` + `none` auth modes AND custom headers.
    const oauthDraft = draftFromExternalMcpConfig({
      id: "oauth-hdr-1",
      name: "OAuth Custom",
      enabled: true,
      transport: {
        type: "streamable_http",
        url: "https://mcp.example.com/mcp",
        auth: {
          kind: "oauth",
          clientId: "cid-rt",
          clientSecretRef: "sec_oauth_rt",
          scopes: ["read"],
          credentialsSecretRef: null,
        },
        headers: [
          {
            name: "X-Tenant",
            sensitive: false,
            value: "acme",
            secretRef: null,
          },
          {
            name: "X-Secret-Tag",
            sensitive: true,
            value: null,
            secretRef: "sec_hdr_rt",
          },
        ],
      },
    });
    const oauthSerialized = serializeMcpDraftToMaskedJson(oauthDraft);
    expect(oauthSerialized.json).toContain('"X-Tenant": "acme"');
    expect(oauthSerialized.json).toContain(
      `"X-Secret-Tag": "${MCP_MASKED_SECRET_SENTINEL}"`,
    );
    const oauthRestored = parseMaskedMcpSnippetToDraft({
      rawInput: oauthSerialized.json,
      snapshot: oauthSerialized.snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(oauthRestored.ok).toBe(true);
    if (oauthRestored.ok) {
      expect(oauthRestored.draft.authKind).toBe("oauth");
      expect(oauthRestored.draft.headerRows).toMatchObject([
        { name: "X-Tenant", sensitive: false, value: "acme" },
        {
          name: "X-Secret-Tag",
          sensitive: true,
          hasStoredSecret: true,
          secretAction: "keep",
        },
      ]);
    }

    const noneDraft = draftFromExternalMcpConfig({
      id: "none-hdr-1",
      name: "None Custom",
      enabled: true,
      transport: {
        type: "streamable_http",
        url: "https://mcp.example.com/mcp",
        auth: { kind: "none" },
        headers: [
          {
            name: "X-Auth-Region",
            sensitive: false,
            value: "eu-west",
            secretRef: null,
          },
        ],
      },
    });
    const noneSerialized = serializeMcpDraftToMaskedJson(noneDraft);
    const noneRestored = parseMaskedMcpSnippetToDraft({
      rawInput: noneSerialized.json,
      snapshot: noneSerialized.snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(noneRestored.ok).toBe(true);
    if (noneRestored.ok) {
      expect(noneRestored.draft.authKind).toBe("none");
      expect(noneRestored.draft.headerRows).toMatchObject([
        { name: "X-Auth-Region", sensitive: false, value: "eu-west" },
      ]);
    }

    // 5. CLI paste with both `--client-id` and `-H` preserves OAuth auth mode AND custom headers.
    const cliCoexist = parseMcpJsonSnippet(
      'claude mcp add --transport http --client-id my-oauth-client -H "X-Tenant: acme" -H "X-Api-Key: example-key-aaaa" linear https://mcp.linear.app/mcp',
    );
    expect(cliCoexist.ok).toBe(true);
    if (cliCoexist.ok) {
      expect(cliCoexist.servers[0]?.sensitiveFieldCount).toBe(1);
      expect(cliCoexist.servers[0]?.input.transport).toEqual({
        type: "streamable_http",
        url: "https://mcp.linear.app/mcp",
        auth: {
          kind: "oauth",
          clientId: "my-oauth-client",
          clientSecret: { action: "clear" },
          scopes: [],
        },
        headers: [
          { name: "X-Tenant", sensitive: false, value: "acme", secret: null },
          {
            name: "X-Api-Key",
            sensitive: true,
            value: null,
            secret: { action: "set", value: "example-key-aaaa" },
          },
        ],
      });
    }
  });

  test("preserves explicit non-sensitive overrides, empty sensitive rows, cleared stored secrets, and verbatim stdio args across Form <-> JSON", () => {
    // 1. Stdio: manual non-sensitive override on secret-looking env key + empty sensitive row + cleared stored secret + verbatim args.
    const stdioDraft = {
      ...createEmptyExternalMcpDraft(),
      name: "verbatim-stdio",
      transportKind: "stdio" as const,
      command: "node",
      args: ["", "  padded  ", "--prefix", "", "tail "],
      envRows: [
        {
          rowId: "e1",
          name: "API_TOKEN",
          sensitive: false,
          value: "public-label",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
        {
          rowId: "e2",
          name: "PENDING_SECRET",
          sensitive: true,
          value: "",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
        {
          rowId: "e3",
          name: "CLEARED_SECRET",
          sensitive: true,
          value: "",
          hasStoredSecret: true,
          secretAction: "clear" as const,
        },
      ],
    };

    const directStdioInput = buildCreateExternalMcpInput(stdioDraft);
    expect(directStdioInput.transport.type).toBe("stdio");
    if (directStdioInput.transport.type === "stdio") {
      expect(directStdioInput.transport.args).toEqual([
        "",
        "  padded  ",
        "--prefix",
        "",
        "tail ",
      ]);
    }

    const stdioSer = serializeMcpDraftToMaskedJson(stdioDraft);
    expect(stdioSer.json).toContain('"API_TOKEN": "public-label"');
    expect(stdioSer.json).toContain('"PENDING_SECRET": ""');
    expect(stdioSer.json).toContain('"CLEARED_SECRET": ""');

    const stdioRt = parseMaskedMcpSnippetToDraft({
      rawInput: stdioSer.json,
      snapshot: stdioSer.snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(stdioRt.ok).toBe(true);
    if (stdioRt.ok) {
      expect(stdioRt.draft.args).toEqual([
        "",
        "  padded  ",
        "--prefix",
        "",
        "tail ",
      ]);
      expect(stdioRt.draft.envRows).toMatchObject([
        { name: "API_TOKEN", sensitive: false, value: "public-label" },
        {
          name: "PENDING_SECRET",
          sensitive: true,
          value: "",
          hasStoredSecret: false,
          secretAction: "set",
        },
        {
          name: "CLEARED_SECRET",
          sensitive: true,
          value: "",
          hasStoredSecret: true,
          secretAction: "clear",
        },
      ]);
    }

    // 2. Remote headers: manual non-sensitive override on secret-looking header + empty sensitive header + cleared stored header.
    const remoteDraft = {
      ...createEmptyExternalMcpDraft(),
      name: "header-meta",
      transportKind: "streamable_http" as const,
      url: "https://mcp.example.com/mcp",
      authKind: "custom_headers" as const,
      headerRows: [
        {
          rowId: "h1",
          name: "X-Auth-Mode",
          sensitive: false,
          value: "tenant-public",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
        {
          rowId: "h2",
          name: "X-Empty-Secret",
          sensitive: true,
          value: "",
          hasStoredSecret: false,
          secretAction: "set" as const,
        },
        {
          rowId: "h3",
          name: "X-Cleared-Key",
          sensitive: true,
          value: "",
          hasStoredSecret: true,
          secretAction: "clear" as const,
        },
      ],
    };
    const remoteSer = serializeMcpDraftToMaskedJson(remoteDraft);
    const remoteRt = parseMaskedMcpSnippetToDraft({
      rawInput: remoteSer.json,
      snapshot: remoteSer.snapshot,
      defaultEnabled: true,
      singleServerOnly: true,
    });
    expect(remoteRt.ok).toBe(true);
    if (remoteRt.ok) {
      expect(remoteRt.draft.headerRows).toMatchObject([
        { name: "X-Auth-Mode", sensitive: false, value: "tenant-public" },
        {
          name: "X-Empty-Secret",
          sensitive: true,
          value: "",
          hasStoredSecret: false,
          secretAction: "set",
        },
        {
          name: "X-Cleared-Key",
          sensitive: true,
          value: "",
          hasStoredSecret: true,
          secretAction: "clear",
        },
      ]);
    }
  });
});
