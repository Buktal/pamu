// Dynamic MCP tool discovery and execution client (Streamable HTTP, legacy SSE, and Stdio
// NDJSON) for Pamu's embedded Pi extension, connecting to Listener A and external MCP servers.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import {
  attachBoundedLineReader,
  buildInitializeParams,
  createBoundedSseParser,
  createTimeoutSignal,
  fetchSameOrigin,
  formatMcpFailureDetail,
  formatMcpToolResult,
  formatWindowsCmdCommandLine,
  HttpMcpClient,
  listToolsPaginated,
  MAX_MCP_HTTP_BODY_BYTES,
  MAX_MCP_SSE_EVENT_BYTES,
  MAX_MCP_STDIO_LINE_BYTES,
  MCP_CALL_TIMEOUT_MS,
  MCP_DISCOVERY_TIMEOUT_MS,
  MCP_TOTAL_DISCOVERY_TIMEOUT_MS,
  readBoundedText,
} from "./mcp_framing.js";

const MCP_CONFIG_FILE_ENV = "PAMU_PI_MCP_CONFIG_FILE";
const MAX_MCP_SERVERS = 64;

// Sanitizes a server or tool identifier segment for `mcp__<server>__<tool>` registration names.
function sanitizeToolSegment(raw) {
  const cleaned = String(raw || "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "tool";
}

// Builds a unique `mcp__<server>__<tool>` registered Pi tool name avoiding built-in collisions.
export function buildRegisteredMcpToolName(serverName, toolName, usedNames) {
  const base = `mcp__${sanitizeToolSegment(serverName)}__${sanitizeToolSegment(toolName)}`;
  if (!usedNames?.has(base.toLowerCase())) {
    if (usedNames) usedNames.add(base.toLowerCase());
    return base;
  }
  let suffix = 2;
  while (usedNames.has(`${base}_${suffix}`.toLowerCase())) {
    suffix += 1;
  }
  const unique = `${base}_${suffix}`;
  usedNames.add(unique.toLowerCase());
  return unique;
}

// Resolves a legacy SSE `event: endpoint` data payload and verifies same-origin safety.
function resolveSameOriginSseEndpoint(baseUrl, rawEndpoint) {
  const base = new URL(baseUrl);
  const resolved = new URL(rawEndpoint.trim(), base);
  if (resolved.origin !== base.origin) {
    throw new Error(
      `Blocked cross-origin SSE endpoint redirect (${resolved.origin})`,
    );
  }
  return resolved.href;
}

// Legacy HTTP+SSE JSON-RPC 2.0 client performing GET + `event: endpoint` discovery and POST dispatch.
class SseMcpClient {
  constructor(server) {
    this.server = server;
    this.url = server.transport.url;
    this.headers = server.transport.headers || {};
    this.messageEndpoint = null;
    this.streamAbort = null;
    this.connectPromise = null;
    this.initialized = false;
    this.initPromise = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  // Opens the persistent SSE GET stream once and awaits the server's `event: endpoint` frame.
  ensureConnected(externalSignal) {
    if (this.messageEndpoint) return Promise.resolve(this.messageEndpoint);
    if (!this.connectPromise) {
      this.connectPromise = this.openSseStream();
    }
    if (!externalSignal) return this.connectPromise;
    return new Promise((resolve, reject) => {
      if (externalSignal.aborted) {
        this.close();
        reject(new Error("MCP SSE connection aborted"));
        return;
      }
      const onAbort = () => {
        this.close();
        reject(new Error("MCP SSE connection aborted"));
      };
      externalSignal.addEventListener("abort", onAbort, { once: true });
      this.connectPromise.then(
        (endpoint) => {
          externalSignal.removeEventListener("abort", onAbort);
          resolve(endpoint);
        },
        (err) => {
          externalSignal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  // Establishes the GET SSE stream, resolves `endpoint`, and pumps incoming JSON-RPC messages.
  async openSseStream() {
    const streamAbort = new AbortController();
    this.streamAbort = streamAbort;
    let discoveryTimedOut = false;
    let discoveryTimer = setTimeout(() => {
      discoveryTimedOut = true;
      streamAbort.abort();
    }, MCP_DISCOVERY_TIMEOUT_MS);
    const clearDiscoveryTimer = () => {
      if (discoveryTimer !== null) {
        clearTimeout(discoveryTimer);
        discoveryTimer = null;
      }
    };

    let resp;
    try {
      resp = await fetchSameOrigin(this.url, {
        method: "GET",
        headers: { ...this.headers, Accept: "text/event-stream" },
        signal: streamAbort.signal,
      });
    } catch (err) {
      clearDiscoveryTimer();
      this.connectPromise = null;
      if (discoveryTimedOut) {
        throw new Error("Timed out waiting for SSE endpoint event");
      }
      throw err;
    }
    if (!resp.ok || !resp.body) {
      clearDiscoveryTimer();
      this.connectPromise = null;
      throw new Error(`SSE connect failed with HTTP ${resp.status}`);
    }

    return new Promise((resolveEndpoint, rejectEndpoint) => {
      let settled = false;
      const failConnect = (err) => {
        if (settled) return;
        settled = true;
        clearDiscoveryTimer();
        this.connectPromise = null;
        rejectEndpoint(err);
      };

      const handleEvent = (eventName, data) => {
        if (eventName === "endpoint" && !settled) {
          try {
            this.messageEndpoint = resolveSameOriginSseEndpoint(this.url, data);
            settled = true;
            clearDiscoveryTimer();
            resolveEndpoint(this.messageEndpoint);
          } catch (err) {
            failConnect(err);
            this.close();
          }
          return;
        }
        if (eventName === "message" || eventName === "") {
          this.dispatchIncomingJson(data);
        }
      };

      void this.pumpSseBody(resp.body, handleEvent)
        .catch((err) => {
          const reason = discoveryTimedOut
            ? new Error("Timed out waiting for SSE endpoint event")
            : err;
          failConnect(reason);
          this.failAllPending(`SSE stream error: ${reason?.message || reason}`);
        })
        .finally(() => {
          failConnect(
            new Error(
              discoveryTimedOut
                ? "Timed out waiting for SSE endpoint event"
                : "SSE stream closed before endpoint discovery",
            ),
          );
          this.failAllPending("SSE MCP stream closed");
          this.messageEndpoint = null;
          this.connectPromise = null;
          this.initialized = false;
          this.initPromise = null;
        });
    });
  }

  // Reads UTF-8 chunks from an SSE ReadableStream with bounded buffering and dispatches events.
  async pumpSseBody(body, onEvent) {
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8");
    const parser = createBoundedSseParser(MAX_MCP_SSE_EVENT_BYTES, onEvent);
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parser.push(decoder.decode(value, { stream: true }));
      }
      const tail = decoder.decode();
      if (tail) parser.push(tail);
      parser.finish();
    } finally {
      reader.releaseLock();
    }
  }

  // Correlates one SSE JSON-RPC frame against pending in-flight requests.
  dispatchIncomingJson(rawText) {
    let frame;
    try {
      frame = JSON.parse(rawText);
    } catch {
      return;
    }
    if (frame && frame.id !== undefined && this.pending.has(frame.id)) {
      const entry = this.pending.get(frame.id);
      this.pending.delete(frame.id);
      entry.resolve(frame);
    }
  }

  // Rejects all pending JSON-RPC callers when the SSE stream drops.
  failAllPending(reason) {
    for (const entry of this.pending.values()) {
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  // Posts a JSON-RPC message to the discovered SSE endpoint and resolves via inline body or SSE.
  async request(method, params, timeoutMs, externalSignal) {
    if (externalSignal?.aborted) {
      throw new Error(`MCP request '${method}' timed out or aborted`);
    }
    const endpoint = await this.ensureConnected(externalSignal);
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise((resolve, reject) => {
      const { signal, cleanup } = createTimeoutSignal(
        timeoutMs,
        externalSignal,
      );
      if (signal.aborted) {
        cleanup();
        reject(new Error(`MCP request '${method}' timed out or aborted`));
        return;
      }
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`MCP request '${method}' timed out or aborted`));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const settleFrame = (frame) => {
        signal.removeEventListener("abort", onAbort);
        cleanup();
        if (frame.error) {
          reject(
            new Error(frame.error.message || `MCP error (${frame.error.code})`),
          );
        } else {
          resolve(frame.result);
        }
      };
      this.pending.set(id, {
        resolve: settleFrame,
        reject: (err) => {
          signal.removeEventListener("abort", onAbort);
          cleanup();
          reject(err);
        },
      });
      void this.postToEndpoint(endpoint, payload, id, signal);
    });
  }

  // Dispatches one JSON-RPC HTTP POST to the discovered legacy SSE message endpoint.
  async postToEndpoint(endpoint, payload, requestId, signal) {
    try {
      const resp = await fetchSameOrigin(endpoint, {
        method: "POST",
        headers: {
          ...this.headers,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(payload),
        signal,
      });
      const text = await readBoundedText(resp, MAX_MCP_HTTP_BODY_BYTES);
      if (!resp.ok) {
        const entry = this.pending.get(requestId);
        if (entry) {
          this.pending.delete(requestId);
          entry.reject(new Error(`HTTP ${resp.status}: ${text.trim()}`));
        }
        return;
      }
      if (text.trim()) {
        this.dispatchIncomingJson(text.trim());
      }
    } catch (err) {
      const entry = this.pending.get(requestId);
      if (entry) {
        this.pending.delete(requestId);
        entry.reject(err);
      }
    }
  }

  // Performs MCP `initialize` + `notifications/initialized` over legacy SSE.
  async initialize(externalSignal) {
    this.initialized = false;
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
      externalSignal,
    );
    if (this.messageEndpoint) {
      const { signal, cleanup } = createTimeoutSignal(
        MCP_DISCOVERY_TIMEOUT_MS,
        externalSignal,
      );
      try {
        await fetchSameOrigin(this.messageEndpoint, {
          method: "POST",
          headers: { ...this.headers, "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }),
          signal,
        }).catch(() => {});
      } finally {
        cleanup();
      }
    }
    this.initialized = true;
  }

  // Re-runs the MCP initialize handshake with single-flight coalescing after any SSE reconnect.
  ensureInitialized(externalSignal) {
    if (this.initialized && this.messageEndpoint) return Promise.resolve();
    if (!this.initPromise) {
      const promise = this.initialize(externalSignal).finally(() => {
        if (this.initPromise === promise) {
          this.initPromise = null;
        }
      });
      this.initPromise = promise;
    }
    return this.initPromise;
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools(externalSignal) {
    return listToolsPaginated(this, externalSignal);
  }

  // Invokes one tool via `tools/call` over legacy SSE, re-initializing first after any disconnect.
  async callTool(name, args, externalSignal) {
    await this.ensureInitialized(externalSignal);
    return this.request(
      "tools/call",
      { name, arguments: args ?? {} },
      MCP_CALL_TIMEOUT_MS,
      externalSignal,
    );
  }

  // Aborts the persistent SSE GET stream and fails any pending requests.
  close() {
    if (this.streamAbort) {
      this.streamAbort.abort();
      this.streamAbort = null;
    }
    this.messageEndpoint = null;
    this.connectPromise = null;
    this.initialized = false;
    this.initPromise = null;
    this.failAllPending("SSE MCP client closed");
  }
}

// NDJSON Stdio JSON-RPC 2.0 client connecting Pi extensions to local stdio MCP servers.
class StdioMcpClient {
  constructor(server) {
    this.server = server;
    this.child = null;
    this.initialized = false;
    this.initPromise = null;
    this.pending = new Map();
    this.nextId = 1;
  }

  // Spawns the stdio MCP child process with ignored stderr, scrubbed Pamu env vars, and bounded NDJSON stdout framing.
  ensureStarted() {
    if (this.child) return;
    const { command, args = [], env = {} } = this.server.transport;
    const childEnv = { ...process.env };
    delete childEnv[MCP_CONFIG_FILE_ENV];
    delete childEnv.PAMU_PI_PERMISSION_MODE;
    delete childEnv.PAMU_PI_WORKSPACE;
    const mergedEnv = { ...childEnv, ...env };
    const isWindowsBatch =
      process.platform === "win32" && /\.(?:cmd|bat)$/i.test(String(command));
    const child = isWindowsBatch
      ? spawn(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", formatWindowsCmdCommandLine(command, args)],
          {
            stdio: ["pipe", "pipe", "ignore"],
            env: mergedEnv,
            windowsHide: true,
            windowsVerbatimArguments: true,
          },
        )
      : spawn(command, args, {
          stdio: ["pipe", "pipe", "ignore"],
          env: mergedEnv,
          windowsHide: true,
        });
    this.child = child;
    const failAll = (reason) => {
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.initPromise = null;
      }
      for (const entry of this.pending.values()) {
        entry.reject(new Error(reason));
      }
      this.pending.clear();
    };
    child.stdin.on("error", (err) => failAll(String(err)));
    attachBoundedLineReader(
      child.stdout,
      MAX_MCP_STDIO_LINE_BYTES,
      (line) => {
        if (!line.trim()) return;
        let frame;
        try {
          frame = JSON.parse(line);
        } catch {
          return;
        }
        if (frame && frame.id !== undefined && this.pending.has(frame.id)) {
          const entry = this.pending.get(frame.id);
          this.pending.delete(frame.id);
          entry.resolve(frame);
        }
      },
      (err) => {
        try {
          child.kill();
        } catch {
          // Ignore already-exited child errors.
        }
        failAll(err.message);
      },
    );
    child.once("error", (err) => failAll(String(err)));
    child.once("exit", (code) =>
      failAll(`Stdio MCP server exited (${code ?? "signal"})`),
    );
  }

  // Sends one NDJSON JSON-RPC request and awaits its matching response within `timeoutMs`.
  request(method, params, timeoutMs, externalSignal) {
    if (externalSignal?.aborted) {
      return Promise.reject(
        new Error(`MCP request '${method}' timed out or aborted`),
      );
    }
    this.ensureStarted();
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    return new Promise((resolve, reject) => {
      if (!this.child?.stdin?.writable) {
        reject(
          new Error(
            `Stdio MCP server '${this.server.name}' stdin is not writable`,
          ),
        );
        return;
      }
      const { signal, cleanup } = createTimeoutSignal(
        timeoutMs,
        externalSignal,
      );
      if (signal.aborted) {
        cleanup();
        reject(new Error(`MCP request '${method}' timed out or aborted`));
        return;
      }
      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        reject(new Error(`MCP request '${method}' timed out or aborted`));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve: (frame) => {
          signal.removeEventListener("abort", onAbort);
          cleanup();
          if (frame.error) {
            reject(
              new Error(
                frame.error.message || `MCP error (${frame.error.code})`,
              ),
            );
          } else {
            resolve(frame.result);
          }
        },
        reject: (err) => {
          signal.removeEventListener("abort", onAbort);
          cleanup();
          reject(err);
        },
      });
      this.child.stdin.write(`${JSON.stringify(payload)}\n`);
    });
  }

  // Performs MCP `initialize` + `notifications/initialized` over stdio.
  async initialize(externalSignal) {
    this.initialized = false;
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
      externalSignal,
    );
    if (this.child?.stdin?.writable) {
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
    }
    this.initialized = true;
  }

  // Re-runs the MCP initialize handshake with single-flight coalescing after any child restart.
  ensureInitialized(externalSignal) {
    if (this.initialized && this.child?.stdin?.writable) {
      return Promise.resolve();
    }
    if (!this.initPromise) {
      const promise = this.initialize(externalSignal).finally(() => {
        if (this.initPromise === promise) {
          this.initPromise = null;
        }
      });
      this.initPromise = promise;
    }
    return this.initPromise;
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools(externalSignal) {
    return listToolsPaginated(this, externalSignal);
  }

  // Invokes one tool via `tools/call` over stdio, re-initializing first after any restart.
  async callTool(name, args, externalSignal) {
    await this.ensureInitialized(externalSignal);
    return this.request(
      "tools/call",
      { name, arguments: args ?? {} },
      MCP_CALL_TIMEOUT_MS,
      externalSignal,
    );
  }

  // Terminates the spawned stdio MCP child process cleanly.
  close() {
    if (this.child) {
      try {
        this.child.kill();
      } catch {
        // Ignore already-exited child errors.
      }
      this.child = null;
    }
    this.initialized = false;
    this.initPromise = null;
  }
}

// Reads authorized MCP server definitions and optional failure report path from Pamu's `0600` config file,
// immediately stripping the config path from `process.env` so child processes cannot read it.
function loadConfiguredMcpConfig() {
  const configPath = (process.env[MCP_CONFIG_FILE_ENV] || "").trim();
  delete process.env[MCP_CONFIG_FILE_ENV];
  if (!configPath) return { servers: [], failureReportPath: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const list = Array.isArray(parsed?.servers) ? parsed.servers : [];
    const failureReportPath =
      typeof parsed?.failureReportPath === "string" &&
      parsed.failureReportPath.trim()
        ? parsed.failureReportPath.trim()
        : null;
    return { servers: list.slice(0, MAX_MCP_SERVERS), failureReportPath };
  } catch {
    return { servers: [], failureReportPath: null };
  }
}

// Writes per-server discovery failures into Pamu's private `0600` report file for structured notices.
function writeRegistrationFailureReport(reportPath, failures) {
  if (!reportPath || failures.length === 0) return;
  try {
    fs.writeFileSync(
      reportPath,
      JSON.stringify({ failures: failures.slice(0, MAX_MCP_SERVERS) }),
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Best-effort diagnostics write must never fail extension startup.
  }
}

// Instantiates the matching transport client for one configured MCP server entry.
function createMcpClient(server) {
  const transportType = server?.transport?.type;
  if (transportType === "http") return new HttpMcpClient(server);
  if (transportType === "sse") return new SseMcpClient(server);
  if (transportType === "stdio") return new StdioMcpClient(server);
  return null;
}

// Registers discovered MCP tools for one server onto `pi`, returning the count registered.
function registerServerTools(
  pi,
  server,
  client,
  tools,
  usedNames,
  readOnlyInternalMcpTools,
) {
  let registeredCount = 0;
  for (const tool of tools) {
    if (!tool || typeof tool.name !== "string" || !tool.name.trim()) continue;
    const registeredName = buildRegisteredMcpToolName(
      server.name,
      tool.name,
      usedNames,
    );
    const isReadOnlyInternal =
      server.isInternal === true &&
      tool.annotations?.readOnlyHint === true &&
      tool.annotations?.destructiveHint !== true;
    if (isReadOnlyInternal) {
      readOnlyInternalMcpTools.add(registeredName.toLowerCase());
    }
    pi.registerTool({
      name: registeredName,
      label: `${server.name}: ${tool.name}`,
      description:
        typeof tool.description === "string" && tool.description.trim()
          ? tool.description
          : `MCP tool '${tool.name}' from server '${server.name}'`,
      parameters:
        tool.inputSchema && typeof tool.inputSchema === "object"
          ? tool.inputSchema
          : { type: "object", properties: {} },
      async execute(_toolCallId, params, signal) {
        const result = await client.callTool(tool.name, params, signal);
        return formatMcpToolResult(server.name, tool.name, result);
      },
    });
    registeredCount += 1;
  }
  return registeredCount;
}

// Connects concurrently to all configured MCP servers under a total discovery budget below Pi's
// `CONTROL_RPC_TIMEOUT`, isolating per-server failures into structured registration notices.
export async function discoverAndRegisterMcpTools(
  pi,
  readOnlyInternalMcpTools,
  activeClients,
  options,
) {
  if (typeof pi?.registerTool !== "function") return [];
  const { servers, failureReportPath } = loadConfiguredMcpConfig();
  if (servers.length === 0) return [];

  const totalTimeoutMs =
    typeof options?.totalTimeoutMs === "number" && options.totalTimeoutMs > 0
      ? options.totalTimeoutMs
      : MCP_TOTAL_DISCOVERY_TIMEOUT_MS;
  const totalAbort = new AbortController();
  const totalTimer = setTimeout(() => totalAbort.abort(), totalTimeoutMs);
  const usedNames = new Set();
  const failures = [];
  const recordFailure = (serverName, detail) => {
    failures.push({ serverName, detail });
    process.stderr.write(
      `pamu-pi-mcp: failed to register tools for '${serverName}': ${detail}\n`,
    );
  };

  try {
    await Promise.all(
      servers.map(async (server) => {
        const serverName = String(server?.name || "unknown");
        const client = createMcpClient(server);
        if (!client) {
          recordFailure(
            serverName,
            `Unsupported MCP transport '${String(server?.transport?.type)}'`,
          );
          return;
        }
        try {
          await client.initialize(totalAbort.signal);
          const tools = await client.listTools(totalAbort.signal);
          const registeredCount = registerServerTools(
            pi,
            server,
            client,
            tools,
            usedNames,
            readOnlyInternalMcpTools,
          );
          if (registeredCount > 0) {
            activeClients.push(client);
          } else {
            client.close();
          }
        } catch (err) {
          client.close();
          const detail = totalAbort.signal.aborted
            ? `MCP tool discovery timed out after ${totalTimeoutMs}ms`
            : formatMcpFailureDetail(err);
          recordFailure(serverName, detail);
        }
      }),
    );
  } finally {
    clearTimeout(totalTimer);
  }

  writeRegistrationFailureReport(failureReportPath, failures);
  return failures;
}
