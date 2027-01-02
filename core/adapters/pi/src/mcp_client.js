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
  listToolsPaginated,
  MAX_MCP_HTTP_BODY_BYTES,
  MAX_MCP_SSE_EVENT_BYTES,
  MAX_MCP_STDIO_LINE_BYTES,
  MCP_CALL_TIMEOUT_MS,
  MCP_DISCOVERY_TIMEOUT_MS,
  parseSseJsonFrames,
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

// Streamable HTTP JSON-RPC 2.0 client connecting Pi extensions to Internal Listener A or HTTP MCP servers.
class HttpMcpClient {
  constructor(server) {
    this.server = server;
    this.url = server.transport.url;
    this.headers = server.transport.headers || {};
    this.sessionId = null;
    this.nextId = 1;
  }

  // Posts one JSON-RPC message with manual same-origin redirects and bounded response reading.
  async postRpc(payload, timeoutMs, externalSignal) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
    try {
      const reqHeaders = {
        ...this.headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (this.sessionId) {
        reqHeaders["Mcp-Session-Id"] = this.sessionId;
      }
      const resp = await fetchSameOrigin(this.url, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(payload),
        signal,
      });
      const nextSid = resp.headers.get("mcp-session-id");
      if (nextSid?.trim()) {
        this.sessionId = nextSid.trim();
      }
      const text = await readBoundedText(resp, MAX_MCP_HTTP_BODY_BYTES);
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}: ${text.trim()}`);
        err.httpStatus = resp.status;
        throw err;
      }
      if (!text.trim()) return null;
      const contentType = (
        resp.headers.get("content-type") || ""
      ).toLowerCase();
      if (contentType.includes("text/event-stream")) {
        const frames = parseSseJsonFrames(text, MAX_MCP_SSE_EVENT_BYTES);
        const match = frames.find((f) => f && f.id === payload.id);
        return match ?? frames[frames.length - 1] ?? null;
      }
      return JSON.parse(text);
    } finally {
      cleanup();
    }
  }

  // Sends one JSON-RPC request and returns its `result`, throwing on protocol error.
  async request(method, params, timeoutMs, externalSignal) {
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const frame = await this.postRpc(payload, timeoutMs, externalSignal);
    if (!frame) {
      throw new Error(
        `MCP server '${this.server.name}' returned empty response for ${method}`,
      );
    }
    if (frame.error) {
      throw new Error(frame.error.message || `MCP error (${frame.error.code})`);
    }
    return frame.result;
  }

  // Performs MCP `initialize` + `notifications/initialized` handshake.
  async initialize() {
    this.sessionId = null;
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
    );
    await this.postRpc(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      MCP_DISCOVERY_TIMEOUT_MS,
    ).catch(() => {});
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools() {
    return listToolsPaginated(this);
  }

  // Invokes one tool via `tools/call`, re-initializing once strictly on HTTP 404 expired session.
  async callTool(name, args, externalSignal) {
    try {
      return await this.request(
        "tools/call",
        { name, arguments: args ?? {} },
        MCP_CALL_TIMEOUT_MS,
        externalSignal,
      );
    } catch (err) {
      if (err && err.httpStatus === 404 && !externalSignal?.aborted) {
        await this.initialize();
        return this.request(
          "tools/call",
          { name, arguments: args ?? {} },
          MCP_CALL_TIMEOUT_MS,
          externalSignal,
        );
      }
      throw err;
    }
  }

  // Releases HTTP session state.
  close() {
    this.sessionId = null;
  }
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
    this.pending = new Map();
    this.nextId = 1;
  }

  // Opens the persistent SSE GET stream once and awaits the server's `event: endpoint` frame.
  ensureConnected() {
    if (this.messageEndpoint) return Promise.resolve(this.messageEndpoint);
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = this.openSseStream();
    return this.connectPromise;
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
    const endpoint = await this.ensureConnected();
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
  async initialize() {
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
    );
    if (this.messageEndpoint) {
      const { signal, cleanup } = createTimeoutSignal(MCP_DISCOVERY_TIMEOUT_MS);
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
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools() {
    return listToolsPaginated(this);
  }

  // Invokes one tool via `tools/call` over legacy SSE.
  callTool(name, args, externalSignal) {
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
    this.failAllPending("SSE MCP client closed");
  }
}

// NDJSON Stdio JSON-RPC 2.0 client connecting Pi extensions to local stdio MCP servers.
class StdioMcpClient {
  constructor(server) {
    this.server = server;
    this.child = null;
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
    const child = spawn(command, args, {
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...childEnv, ...env },
      windowsHide: true,
    });
    this.child = child;
    const failAll = (reason) => {
      if (this.child === child) {
        this.child = null;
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
  async initialize() {
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
    );
    if (this.child?.stdin?.writable) {
      this.child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
      );
    }
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools() {
    return listToolsPaginated(this);
  }

  // Invokes one tool via `tools/call` over stdio.
  callTool(name, args, externalSignal) {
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
  }
}

// Reads authorized MCP server definitions from the private `0600` config file injected by Pamu,
// immediately stripping the config path from `process.env` so child processes cannot read it.
function loadConfiguredMcpServers() {
  const configPath = (process.env[MCP_CONFIG_FILE_ENV] || "").trim();
  delete process.env[MCP_CONFIG_FILE_ENV];
  if (!configPath) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
    const list = Array.isArray(parsed?.servers) ? parsed.servers : [];
    return list.slice(0, MAX_MCP_SERVERS);
  } catch {
    return [];
  }
}

// Converts an MCP `CallToolResult` into Pi's `{ content, details }` tool execution return shape.
function formatMcpToolResult(serverName, toolName, result) {
  const rawContent = Array.isArray(result?.content) ? result.content : [];
  const content = rawContent.map((block) => {
    if (block && block.type === "text" && typeof block.text === "string") {
      return { type: "text", text: block.text };
    }
    return { type: "text", text: JSON.stringify(block) };
  });
  if (content.length === 0) {
    content.push({ type: "text", text: JSON.stringify(result ?? {}) });
  }
  const isError = result?.isError === true;
  if (isError) {
    const msg = content.map((c) => c.text).join("\n") || "MCP tool call failed";
    throw new Error(msg);
  }
  return {
    content,
    details: { server: serverName, tool: toolName, isError: false },
  };
}

// Connects to all configured MCP servers and dynamically registers their tools on `pi`.
export async function discoverAndRegisterMcpTools(
  pi,
  readOnlyInternalMcpTools,
  activeClients,
) {
  if (typeof pi?.registerTool !== "function") return;
  const servers = loadConfiguredMcpServers();
  if (servers.length === 0) return;

  const usedNames = new Set();
  await Promise.all(
    servers.map(async (server) => {
      const transportType = server?.transport?.type;
      let client;
      if (transportType === "http") {
        client = new HttpMcpClient(server);
      } else if (transportType === "sse") {
        client = new SseMcpClient(server);
      } else if (transportType === "stdio") {
        client = new StdioMcpClient(server);
      } else {
        process.stderr.write(
          `pamu-pi-mcp: skipping '${server?.name || "unknown"}' with unsupported transport '${String(transportType)}'\n`,
        );
        return;
      }
      try {
        await client.initialize();
        const tools = await client.listTools();
        let registeredCount = 0;
        for (const tool of tools) {
          if (!tool || typeof tool.name !== "string" || !tool.name.trim())
            continue;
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
        if (registeredCount > 0) {
          activeClients.push(client);
        } else {
          client.close();
        }
      } catch (err) {
        client.close();
        process.stderr.write(
          `pamu-pi-mcp: failed to register tools for '${server.name}': ${err?.message || err}\n`,
        );
      }
    }),
  );
}
