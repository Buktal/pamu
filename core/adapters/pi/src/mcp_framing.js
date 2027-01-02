// Bounded HTTP, SSE, and NDJSON framing helpers with manual same-origin redirect enforcement
// shared across Pamu's embedded Pi MCP transport clients.

export const MAX_MCP_HTTP_BODY_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_SSE_EVENT_BYTES = 8 * 1024 * 1024;
export const MAX_MCP_STDIO_LINE_BYTES = 8 * 1024 * 1024;
export const MAX_SAME_ORIGIN_REDIRECTS = 3;
export const MAX_MCP_TOOLS_PER_SERVER = 128;
export const MAX_MCP_LIST_PAGES = 16;
export const MCP_PROTOCOL_VERSION = "2025-03-26";
export const MCP_DISCOVERY_TIMEOUT_MS = 6_000;
export const MCP_TOTAL_DISCOVERY_TIMEOUT_MS = 8_000;
export const MCP_CALL_TIMEOUT_MS = 180_000;
export const MAX_MCP_FAILURE_DETAIL_CHARS = 512;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const POST_REDIRECT_STATUSES = new Set([307, 308]);

// Combines an optional caller AbortSignal with a hard millisecond deadline.
export function createTimeoutSignal(timeoutMs, externalSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
}

// Performs `fetch` with `redirect: "manual"`, following up to 3 same-origin redirects and
// restricting POST redirects strictly to 307/308 to prevent credential leaks or method mutation.
export async function fetchSameOrigin(rawUrl, init) {
  const method = String(init?.method || "GET").toUpperCase();
  let currentUrl = new URL(rawUrl);
  for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop += 1) {
    const resp = await fetch(currentUrl.href, {
      ...init,
      redirect: "manual",
    });
    if (!REDIRECT_STATUSES.has(resp.status)) {
      return resp;
    }
    if (hop === MAX_SAME_ORIGIN_REDIRECTS) {
      throw new Error(
        `MCP request exceeded maximum same-origin redirect hops (${MAX_SAME_ORIGIN_REDIRECTS})`,
      );
    }
    if (method === "POST" && !POST_REDIRECT_STATUSES.has(resp.status)) {
      throw new Error(
        `Blocked non-preserving HTTP ${resp.status} redirect on POST`,
      );
    }
    const location = resp.headers.get("location");
    if (!location) {
      throw new Error(`HTTP ${resp.status} redirect missing Location header`);
    }
    const nextUrl = new URL(location, currentUrl);
    if (nextUrl.origin !== currentUrl.origin) {
      throw new Error(
        `Blocked cross-origin MCP redirect (${currentUrl.origin} -> ${nextUrl.origin})`,
      );
    }
    await resp.body?.cancel?.().catch(() => {});
    currentUrl = nextUrl;
  }
  throw new Error("Unexpected redirect loop exit");
}

// Streams an HTTP response body into UTF-8 text while enforcing a hard cumulative byte cap.
export async function readBoundedText(
  resp,
  maxBytes = MAX_MCP_HTTP_BODY_BYTES,
) {
  if (!resp.body) return "";
  const reader = resp.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let totalBytes = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `MCP HTTP response exceeded maximum size (${maxBytes} bytes)`,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    return text;
  } finally {
    reader.releaseLock();
  }
}

// Creates a stateful incremental SSE parser capping both line buffer and event data bytes.
export function createBoundedSseParser(maxEventBytes, onEvent) {
  let lineBuffer = "";
  let eventName = "";
  let dataLines = [];
  let eventBytes = 0;

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = "";
      eventBytes = 0;
      return;
    }
    const data = dataLines.join("\n").trim();
    const name = eventName || "message";
    eventName = "";
    dataLines = [];
    eventBytes = 0;
    if (data) onEvent(name, data);
  };

  const processLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) {
      flush();
    } else if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const value = line.slice(5).trimStart();
      eventBytes += Buffer.byteLength(value, "utf8") + 1;
      if (eventBytes > maxEventBytes) {
        throw new Error(
          `SSE event payload exceeded maximum size (${maxEventBytes} bytes)`,
        );
      }
      dataLines.push(value);
    }
  };

  return {
    push(chunkText) {
      let start = 0;
      while (start < chunkText.length) {
        const nl = chunkText.indexOf("\n", start);
        if (nl === -1) {
          lineBuffer += chunkText.slice(start);
          if (Buffer.byteLength(lineBuffer, "utf8") > maxEventBytes) {
            throw new Error(
              `SSE line exceeded maximum buffer size (${maxEventBytes} bytes)`,
            );
          }
          break;
        }
        const segment = chunkText.slice(start, nl);
        const fullLine = lineBuffer.length > 0 ? lineBuffer + segment : segment;
        lineBuffer = "";
        if (Buffer.byteLength(fullLine, "utf8") > maxEventBytes) {
          throw new Error(
            `SSE line exceeded maximum buffer size (${maxEventBytes} bytes)`,
          );
        }
        processLine(fullLine);
        start = nl + 1;
      }
    },
    finish() {
      if (lineBuffer.length > 0) {
        processLine(lineBuffer);
        lineBuffer = "";
      }
      flush();
    },
  };
}

// Extracts JSON-RPC response objects from a bounded Streamable HTTP `text/event-stream` body.
export function parseSseJsonFrames(
  bodyText,
  maxEventBytes = MAX_MCP_SSE_EVENT_BYTES,
) {
  const frames = [];
  const parser = createBoundedSseParser(maxEventBytes, (_name, data) => {
    try {
      frames.push(JSON.parse(data));
    } catch {
      // Ignore non-JSON SSE keepalive events.
    }
  });
  parser.push(bodyText);
  parser.finish();
  return frames;
}

// Attaches a byte-bounded UTF-8 NDJSON line reader to a Node readable stream.
export function attachBoundedLineReader(stream, maxLineBytes, onLine, onError) {
  const chunks = [];
  let bufferedBytes = 0;

  const flushChunk = (buf) => {
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) {
        const tail = buf.subarray(start);
        bufferedBytes += tail.length;
        if (bufferedBytes > maxLineBytes) {
          onError(
            new Error(
              `Stdio MCP frame exceeded maximum size (${maxLineBytes} bytes)`,
            ),
          );
          return;
        }
        chunks.push(tail);
        return;
      }
      const part = buf.subarray(start, nl);
      if (bufferedBytes + part.length > maxLineBytes) {
        onError(
          new Error(
            `Stdio MCP frame exceeded maximum size (${maxLineBytes} bytes)`,
          ),
        );
        return;
      }
      chunks.push(part);
      const lineBuf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      chunks.length = 0;
      bufferedBytes = 0;
      const line = lineBuf.toString("utf8").replace(/\r$/, "");
      onLine(line);
      start = nl + 1;
    }
  };

  stream.on("data", (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    flushChunk(buf);
  });
}

// Builds standard MCP `initialize` request parameters for Pamu's Pi extension.
export function buildInitializeParams() {
  return {
    protocolVersion: MCP_PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: "pamu-pi", version: "1.0.0" },
  };
}

// Paginates `tools/list` on any MCP client implementing `request(...)` up to `MAX_MCP_TOOLS_PER_SERVER`.
export async function listToolsPaginated(client, externalSignal) {
  const tools = [];
  let cursor;
  for (let page = 0; page < MAX_MCP_LIST_PAGES; page += 1) {
    const result = await client.request(
      "tools/list",
      cursor ? { cursor } : {},
      MCP_DISCOVERY_TIMEOUT_MS,
      externalSignal,
    );
    const batch = Array.isArray(result?.tools) ? result.tools : [];
    for (const tool of batch) {
      if (tools.length >= MAX_MCP_TOOLS_PER_SERVER) return tools;
      tools.push(tool);
    }
    cursor =
      typeof result?.nextCursor === "string" && result.nextCursor
        ? result.nextCursor
        : undefined;
    if (!cursor) break;
  }
  return tools;
}

// Escapes one argument token for Windows `cmd.exe /d /s /c` invocation of a non-unwrappable `.cmd`/`.bat` file.
// Rejects control chars and batch-unquotable metacharacters (`"`, `%`, `!`) instead of corrupting
// valid double-quoted paths or arguments with literal carets.
function escapeWindowsCmdToken(token, quoteIfNeeded) {
  if (/[\r\n\0]/.test(token)) {
    throw new Error(
      "Windows batch command argument contains control characters",
    );
  }
  if (/["%!]/.test(token)) {
    throw new Error(
      "Windows batch command argument contains unsafe batch metacharacters",
    );
  }
  const needsQuotes =
    quoteIfNeeded || token.length === 0 || /[\s&|<>()^;=,]/.test(token);
  if (!needsQuotes) {
    return token;
  }
  return `"${token.replace(/(\\+)$/, "$1$1")}"`;
}

// Formats a safe Windows `cmd.exe /d /s /c` command line for batch scripts that cannot be unwrapped to `.exe`/Node.
export function formatWindowsCmdCommandLine(command, args) {
  const parts = [
    escapeWindowsCmdToken(String(command), true),
    ...(Array.isArray(args)
      ? args.map((arg) => escapeWindowsCmdToken(String(arg), false))
      : []),
  ];
  return `"${parts.join(" ")}"`;
}

// Truncates a failure diagnostic into a bounded single-line detail string.
export function formatMcpFailureDetail(err) {
  const raw = String(err?.message || err || "Unknown MCP error")
    .replace(/\s+/g, " ")
    .trim();
  if (raw.length <= MAX_MCP_FAILURE_DETAIL_CHARS) return raw;
  return `${raw.slice(0, MAX_MCP_FAILURE_DETAIL_CHARS)}...`;
}

// Converts an MCP `CallToolResult` into Pi's `{ content, details }` tool execution return shape.
export function formatMcpToolResult(serverName, toolName, result) {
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

// Streamable HTTP JSON-RPC 2.0 client connecting Pi extensions to Internal Listener A or HTTP MCP servers.
export class HttpMcpClient {
  constructor(server) {
    this.server = server;
    this.url = server.transport.url;
    this.headers = server.transport.headers || {};
    this.sessionId = null;
    this.sessionGen = 0;
    this.initPromise = null;
    this.nextId = 1;
  }

  // Posts one JSON-RPC message with manual same-origin redirects and bounded response reading.
  async postRpc(payload, timeoutMs, externalSignal, options) {
    const { signal, cleanup } = createTimeoutSignal(timeoutMs, externalSignal);
    const sentGen = this.sessionGen;
    const sentSessionId = options?.omitSessionId ? null : this.sessionId;
    try {
      const reqHeaders = {
        ...this.headers,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      };
      if (sentSessionId) {
        reqHeaders["Mcp-Session-Id"] = sentSessionId;
      }
      const resp = await fetchSameOrigin(this.url, {
        method: "POST",
        headers: reqHeaders,
        body: JSON.stringify(payload),
        signal,
      });
      const nextSid = resp.headers.get("mcp-session-id");
      if (nextSid?.trim() && this.sessionGen === sentGen) {
        this.sessionId = nextSid.trim();
      }
      const text = await readBoundedText(resp, MAX_MCP_HTTP_BODY_BYTES);
      if (!resp.ok) {
        const err = new Error(`HTTP ${resp.status}: ${text.trim()}`);
        err.httpStatus = resp.status;
        err.sentSessionId = sentSessionId;
        err.sessionGen = sentGen;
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
  async request(method, params, timeoutMs, externalSignal, options) {
    const id = this.nextId++;
    const payload = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    };
    const frame = await this.postRpc(
      payload,
      timeoutMs,
      externalSignal,
      options,
    );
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

  // Performs MCP `initialize` + `notifications/initialized` with single-flight coalescing.
  initialize(externalSignal) {
    if (!this.initPromise) {
      const promise = this.performInitialize(externalSignal).finally(() => {
        if (this.initPromise === promise) {
          this.initPromise = null;
        }
      });
      this.initPromise = promise;
    }
    return this.initPromise;
  }

  // Executes one fresh MCP HTTP session handshake and advances `sessionGen`.
  async performInitialize(externalSignal) {
    this.sessionId = null;
    this.sessionGen += 1;
    await this.request(
      "initialize",
      buildInitializeParams(),
      MCP_DISCOVERY_TIMEOUT_MS,
      externalSignal,
      { omitSessionId: true },
    );
    await this.postRpc(
      { jsonrpc: "2.0", method: "notifications/initialized" },
      MCP_DISCOVERY_TIMEOUT_MS,
      externalSignal,
    ).catch(() => {});
  }

  // Re-initializes the HTTP session once per expired generation under single-flight coalescing.
  async reinitializeOn404(failedGen, externalSignal) {
    if (this.initPromise) {
      await this.initPromise;
      return;
    }
    if (this.sessionGen !== failedGen) {
      return;
    }
    await this.initialize(externalSignal);
  }

  // Lists tools with bounded pagination up to `MAX_MCP_TOOLS_PER_SERVER`.
  listTools(externalSignal) {
    return listToolsPaginated(this, externalSignal);
  }

  // Invokes one tool via `tools/call`; on HTTP 404 expired session, re-handshakes once and
  // surfaces an explicit session-reinitialized error instead of silently replaying side effects.
  async callTool(name, args, externalSignal) {
    const callGen = this.sessionGen;
    try {
      return await this.request(
        "tools/call",
        { name, arguments: args ?? {} },
        MCP_CALL_TIMEOUT_MS,
        externalSignal,
      );
    } catch (err) {
      if (
        err &&
        err.httpStatus === 404 &&
        err.sentSessionId &&
        !externalSignal?.aborted
      ) {
        await this.reinitializeOn404(err.sessionGen ?? callGen, externalSignal);
        throw new Error(
          `HTTP 404: MCP session for '${this.server.name}' expired and was re-initialized; verify side effects before retrying '${name}'`,
        );
      }
      throw err;
    }
  }

  // Releases HTTP session state.
  close() {
    this.sessionId = null;
    this.sessionGen += 1;
    this.initPromise = null;
  }
}
