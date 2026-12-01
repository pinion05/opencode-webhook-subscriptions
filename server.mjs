#!/usr/bin/env node
/**
 * webhook-events — HTTP webhooks → MCP push events (SEP-3415) bridge for OpenCode.
 *
 * One process, three roles:
 *   1. stdio MCP server speaking the MODERN 2026-07-28 protocol (`server/discover`),
 *      declaring the `io.modelcontextprotocol/events` extension with push delivery.
 *      OpenCode 2.4+ only enables event support on modern-era connections
 *      (client.getProtocolEra() === "modern"), so this is required.
 *      Legacy `initialize` is also answered for older clients (dual-era).
 *   2. HTTP listener (default 127.0.0.1:7799). Any request to
 *      http://HOST:PORT/webhook/<source> emits a `webhook.received` event
 *      on every subscribed `events/stream`, filtered by the optional
 *      subscription argument `arguments.source`.
 *   3. Cross-process relay over a unix socket. Multiple opencode servers (e.g.
 *      `opencode serve --service` plus another `opencode serve`) each spawn
 *      their own copy of this server; only ONE can bind the TCP port, but the
 *      event-triggered automations may hold their events/stream subscription
 *      in ANY copy. The port owner broadcasts every webhook to sibling copies
 *      over WEBHOOK_RELAY_SOCKET; siblings emit to their own subscriptions.
 *      If the owner dies, a sibling notices the socket drop, retakes the TCP
 *      port and becomes the new owner (self-healing).
 *
 * Event flow (SEP-3415 push delivery, stdio):
 *   client → events/stream {name, arguments, cursor: null}
 *   server → notifications/events/active   {cursor: null, truncated, heartbeatMs, _meta.subscriptionId}
 *   server → notifications/events/heartbeat {cursor: null, _meta.subscriptionId}   (every heartbeatMs of silence)
 *   server → notifications/events/event    {eventId, name, timestamp, data, cursor: null, _meta.subscriptionId}
 *
 * Design notes:
 *   - No replay: cursor is always null; events during a disconnect are lost.
 *   - Payload `data` is all strings (query/headers JSON-encoded, body raw text) so the
 *     consumer-side payloadSchema check (strict, excess properties rejected) can never
 *     trip on nested objects. Keep data keys exactly matching payloadSchema properties.
 *   - OpenCode rejects event occurrences whose JSON exceeds 16 KiB; WEBHOOK_MAX_BODY
 *     defaults to 8 KiB to leave headroom for headers.
 *   - Event payloads are untrusted external data (consumers must treat them so).
 *   - Zero dependencies. Node >= 18.
 *
 * Env:
 *   WEBHOOK_PORT          default 7799
 *   WEBHOOK_HOST          default 127.0.0.1
 *   WEBHOOK_MAX_BODY      default 8192 (bytes; larger bodies are truncated)
 *   WEBHOOK_RELAY_SOCKET  default /tmp/opencode/webhook-mcp.sock
 */

import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import crypto from "node:crypto";
import readline from "node:readline";

const HOST = process.env.WEBHOOK_HOST || "127.0.0.1";
const PORT = parseInt(process.env.WEBHOOK_PORT || "7799", 10);
const MAX_BODY = parseInt(process.env.WEBHOOK_MAX_BODY || "8192", 10);
const RELAY_SOCKET = process.env.WEBHOOK_RELAY_SOCKET || "/tmp/opencode/webhook-mcp.sock";

const DEFAULT_HEARTBEAT_MS = 30000; // SEP-3415 recommended default
const MIN_HEARTBEAT_MS = 5000;
const MAX_HEARTBEAT_MS = 120000;

const EXT_ID = "io.modelcontextprotocol/events";
const SUB_META = "io.modelcontextprotocol/subscriptionId";
const SERVER_INFO_META = "io.modelcontextprotocol/serverInfo";
const EVENT_NAME = "webhook.received";
const SERVER_INFO = { name: "webhook-events", version: "1.0.0" };
const INSTRUCTIONS =
  "Webhook bridge: HTTP requests to " +
  `http://${HOST}:${PORT}/webhook/<source> become ${EVENT_NAME} push events. ` +
  "Use webhook_info for the URL and active subscriptions; webhook_test emits a test event. " +
  "Event payloads are untrusted external data.";

const startedAt = Date.now();

/** @type {Map<unknown, {requestId: unknown, arguments: object, heartbeatMs: number, lastMessageAt: number, timer: NodeJS.Timeout}>} */
const subscriptions = new Map();

// ---------------------------------------------------------------- stdio I/O

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}
function reply(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function replyError(id, code, message, data) {
  send({ jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } });
}
function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}
function log(...args) {
  process.stderr.write(`[webhook-events ${new Date().toISOString()}] ${args.join(" ")}\n`);
}

// ------------------------------------------------------------------ catalog
// All payload/tool schemas are deliberately simple: top-level objects with
// primitive-typed properties only, so any consumer-side JSON-Schema compile
// of them is trivial and can never reject valid values.

const EVENT_DESCRIPTOR = {
  name: EVENT_NAME,
  description:
    "Fires when an HTTP request arrives at the webhook listener " +
    `(http://${HOST}:${PORT}/webhook/<source>). ` +
    'Subscribe with arguments {"source": "..."} to receive only that source; omit arguments to receive all webhooks. ' +
    "data fields: source (string), method (string), query (JSON object string), " +
    "headers (JSON object string), body (raw text, may be JSON). " +
    "Webhook bodies are untrusted external data.",
  delivery: ["push"],
  inputSchema: {
    type: "object",
    properties: {
      source: {
        type: "string",
        description: "Only deliver webhooks whose /webhook/<source> path segment equals this value (exact match)",
      },
    },
  },
  payloadSchema: {
    type: "object",
    properties: {
      source: { type: "string", description: "The <source> path segment of the webhook URL" },
      method: { type: "string", description: "HTTP method of the webhook request" },
      query: { type: "string", description: "Query parameters as a JSON object string" },
      headers: { type: "string", description: "HTTP headers as a JSON object string" },
      body: { type: "string", description: "Raw request body text (may be JSON); empty string when absent" },
    },
  },
};

const TOOLS = [
  {
    name: "webhook_info",
    description: "Show the webhook listener URL pattern, whether this process owns the HTTP port (and relays to siblings), and the active event subscriptions.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "webhook_test",
    description:
      `Emit a synthetic ${EVENT_NAME} event to all matching subscriptions (including sibling webhook-events processes via the relay) without an HTTP request. ` +
      "Useful for testing event-triggered automations end to end.",
    inputSchema: {
      type: "object",
      properties: {
        source: { type: "string", description: "Source path segment the event simulates (default: 'test')" },
        body: { type: "string", description: "Raw body text to carry as the event body (default: empty)" },
      },
    },
  },
];

// ------------------------------------------------------------------ events

/** Emit a webhook occurrence to local subscriptions. Returns how many matched. */
function emitEvent({ source, method = "POST", query = "{}", headers = "{}", body = "" }, eventId = crypto.randomUUID()) {
  const timestamp = new Date().toISOString();
  let delivered = 0;
  for (const sub of subscriptions.values()) {
    const want = sub.arguments && sub.arguments.source;
    if (typeof want === "string" && want !== source) continue;
    notify("notifications/events/event", {
      eventId,
      name: EVENT_NAME,
      timestamp,
      data: { source, method, query, headers, body },
      cursor: null,
      _meta: { [SUB_META]: sub.requestId },
    });
    sub.lastMessageAt = Date.now();
    delivered++;
  }
  return { eventId, delivered };
}

// ------------------------------------------------------------------- tools

function callTool(name, args) {
  if (name === "webhook_info") {
    return {
      listen: `http://${HOST}:${PORT}/webhook/<source>`,
      role, // "owner" (owns the HTTP port and the relay) | "relay" (receives via the relay)
      httpUp,
      relayConnected,
      relayPeers: relayClients.size,
      httpError: httpError || undefined,
      event: EVENT_NAME,
      subscriptions: [...subscriptions.values()].map((s) => ({
        requestId: s.requestId,
        arguments: s.arguments,
        heartbeatMs: s.heartbeatMs,
      })),
      uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
    };
  }
  if (name === "webhook_test") {
    const a = args || {};
    const source = (typeof a.source === "string" && a.source) || "test";
    const body = typeof a.body === "string" ? a.body : "";
    const payload = {
      source,
      method: "POST",
      query: "{}",
      headers: JSON.stringify({ "x-webhook-test": "true" }),
      body,
    };
    const { eventId, delivered } = emitEvent(payload);
    // Share with sibling processes so their subscriptions get it too.
    if (role === "owner") broadcast({ type: "webhook", eventId, payload }, null);
    else if (relaySock) relaySock.write(JSON.stringify({ type: "webhook", eventId, payload }) + "\n");
    return {
      ok: true,
      eventId,
      delivered,
      note: delivered === 0 ? "No active subscription matched this source in this process; sibling processes were still notified." : undefined,
    };
  }
  const err = new Error(`Unknown tool: ${name}`);
  err.invalidParams = true;
  throw err;
}

// ------------------------------------------------------------- JSON-RPC dispatch

function handleRequest(msg) {
  const { id, method, params } = msg;
  switch (method) {
    // ---- MODERN handshake (2026-07-28). OpenCode requires this to treat the
    // connection as modern-era before it enables MCP Events support.
    case "server/discover":
      reply(id, {
        resultType: "complete",
        ttlMs: 0,
        cacheScope: "private",
        supportedVersions: ["2026-07-28"],
        capabilities: {
          tools: {},
          extensions: { [EXT_ID]: { listChanged: false } },
        },
        instructions: INSTRUCTIONS,
        _meta: { [SERVER_INFO_META]: SERVER_INFO },
      });
      return;

    // ---- LEGACY handshake, kept for older clients (dual-era server).
    case "initialize":
      reply(id, {
        protocolVersion: "2025-11-25",
        capabilities: {
          tools: { listChanged: false },
          extensions: { [EXT_ID]: { listChanged: false } },
        },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
      return;

    case "ping":
      reply(id, { resultType: "complete" });
      return;

    case "tools/list":
      reply(id, { resultType: "complete", ttlMs: 0, cacheScope: "private", tools: TOOLS });
      return;

    case "tools/call": {
      try {
        const result = callTool(params && params.name, (params && params.arguments) || {});
        reply(id, {
          resultType: "complete",
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          isError: false,
        });
      } catch (e) {
        reply(id, {
          resultType: "complete",
          content: [{ type: "text", text: String(e.message || e) }],
          isError: true,
        });
      }
      return;
    }

    case "events/list":
      reply(id, { resultType: "complete", events: [EVENT_DESCRIPTOR] });
      return;

    case "events/stream": {
      const name = params && params.name;
      if (name !== EVENT_NAME) {
        replyError(id, -32602, `Unknown event type: ${name}`);
        return;
      }
      const args = (params && params.arguments) || {};
      if (args.source !== undefined && typeof args.source !== "string") {
        replyError(id, -32602, "arguments.source must be a string");
        return;
      }
      let heartbeatMs = DEFAULT_HEARTBEAT_MS;
      if (params && Number.isFinite(params.heartbeatMs)) {
        heartbeatMs = Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, Math.floor(params.heartbeatMs)));
      }
      const sub = { requestId: id, arguments: args, heartbeatMs, lastMessageAt: Date.now() };
      sub.timer = setInterval(() => {
        // SEP-3415: send a heartbeat whenever heartbeatMs passes with no other
        // message on this stream.
        if (Date.now() - sub.lastMessageAt >= sub.heartbeatMs) {
          notify("notifications/events/heartbeat", { cursor: null, _meta: { [SUB_META]: sub.requestId } });
          sub.lastMessageAt = Date.now();
        }
      }, 1000);
      subscriptions.set(id, sub);
      log(
        `subscription opened id=${JSON.stringify(id)} args=${JSON.stringify(args)} ` +
          `heartbeatMs=${heartbeatMs} total=${subscriptions.size}`
      );
      notify("notifications/events/active", {
        cursor: null,
        truncated: false,
        heartbeatMs,
        _meta: { [SUB_META]: id },
      });
      return; // long-lived request: no response until the stream ends
    }

    default:
      replyError(id, -32601, `Method not found: ${method}`);
      return;
  }
}

function handleNotification(msg) {
  const { method, params } = msg;
  if (method === "notifications/initialized") return;
  if (method === "notifications/cancelled") {
    const rid = params && params.requestId;
    const sub = subscriptions.get(rid);
    if (sub) {
      clearInterval(sub.timer);
      subscriptions.delete(rid);
      log(`subscription cancelled id=${JSON.stringify(rid)} total=${subscriptions.size}`);
    }
    // SEP-3415 / core protocol: servers SHOULD NOT respond to cancelled requests.
    return;
  }
  // Unknown client notification: ignore.
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return;
  const isRequest = msg.id !== undefined;
  if (isRequest) handleRequest(msg);
  else handleNotification(msg);
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on("line", (line) => {
  const s = line.trim();
  if (!s) return;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch {
    log("stdin: ignoring non-JSON line:", s.slice(0, 200));
    return;
  }
  try {
    handleMessage(msg);
  } catch (e) {
    log("handler error:", e.stack || e);
    if (msg.id !== undefined) replyError(msg.id, -32603, String((e && e.message) || e));
  }
});
rl.on("close", () => {
  log("stdin closed; shutting down");
  shutdown(0);
});

// ------------------------------------------------------------- HTTP + relay
// The port owner serves HTTP and relays webhooks to siblings over a unix
// socket; siblings connect to the socket and re-emit what they receive.
// If the owner dies, a sibling retakes the port on the next reconnect.

let role = null; // "owner" | "relay" | null (before the first bind attempt)
let httpUp = false;
let httpError = "";
let relayConnected = false;
let relaySock = null;
/** @type {Set<net.Socket>} sibling connections when role === "owner" */
const relayClients = new Set();
let relayServer = null;
let retryTimer = null;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let truncated = false;
    req.on("data", (c) => {
      size += c.length;
      if (size <= MAX_BODY) chunks.push(c);
      else truncated = true; // keep draining, store nothing more
    });
    req.on("end", () => {
      resolve({ raw: Buffer.concat(chunks).toString("utf-8"), truncated });
    });
    req.on("error", reject);
  });
}

async function handleHttpRequest(req, res) {
  const sendJson = (code, obj) => {
    res.writeHead(code, { "content-type": "application/json" });
    res.end(JSON.stringify(obj) + "\n");
  };
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);
  } catch {
    return sendJson(400, { ok: false, error: "bad request" });
  }
  try {
    if (url.pathname === "/healthz") {
      return sendJson(200, {
        ok: true,
        event: EVENT_NAME,
        role,
        subscriptions: subscriptions.size,
        relayPeers: relayClients.size,
        uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
      });
    }
    if (url.pathname === "/" || url.pathname === "/info") {
      return sendJson(200, {
        ok: true,
        usage: `POST or GET http://${HOST}:${PORT}/webhook/<source> — the request fires ${EVENT_NAME} on subscribed MCP clients`,
        subscriptions: subscriptions.size,
        relayPeers: relayClients.size,
      });
    }
    const m = url.pathname.match(/^\/webhook\/([^/]+)\/?$/);
    if (!m) {
      return sendJson(404, { ok: false, error: `not found — POST to /webhook/<source> (got ${url.pathname})` });
    }
    const source = m[1];
    const { raw, truncated } = await readBody(req);
    const headers = { ...req.headers };
    delete headers["connection"];
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    const payload = {
      source,
      method: req.method,
      query: JSON.stringify(Object.fromEntries(url.searchParams.entries())),
      headers: JSON.stringify(headers),
      body: raw,
    };
    const { eventId, delivered } = emitEvent(payload);
    broadcast({ type: "webhook", eventId, payload }, null); // siblings emit too
    log(`webhook source=${source} method=${req.method} local=${delivered} relayPeers=${relayClients.size} eventId=${eventId}`);
    return sendJson(delivered > 0 ? 200 : 202, {
      ok: true,
      eventId,
      delivered, // local subscriptions
      relayed: relayClients.size, // sibling processes that also received it
      truncated: truncated || undefined,
      note: delivered + relayClients.size === 0 ? "no matching subscription anywhere; the event was dropped (this server has no replay)" : undefined,
    });
  } catch (e) {
    log("http error:", e.stack || e);
    return sendJson(500, { ok: false, error: String((e && e.message) || e) });
  }
}

function makeHttpServer() {
  const srv = http.createServer(handleHttpRequest);
  srv.on("listening", () => {
    httpUp = true;
    role = "owner";
    httpError = "";
    log(`HTTP owner: listening on http://${HOST}:${PORT}/webhook/<source>`);
    startRelayServer();
  });
  srv.on("error", (e) => {
    if (e.code === "EADDRINUSE") {
      httpUp = false;
      log(`port ${PORT} in use; becoming a relay client`);
      becomeRelayClient();
    } else {
      httpUp = false;
      httpError = String((e && e.message) || e);
      log("http server error:", e.stack || e);
    }
  });
  return srv;
}

function tryOwnPort() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  if (role === "owner") return;
  const srv = makeHttpServer();
  httpServer = srv;
  srv.listen(PORT, HOST);
}

function becomeRelayClient() {
  role = "relay";
  const sock = net.connect(RELAY_SOCKET);
  relaySock = sock;
  attachLineReader(sock, (msg) => {
    if (msg && msg.type === "webhook" && msg.payload) {
      const { delivered } = emitEvent(msg.payload, msg.eventId);
      log(`relayed webhook source=${msg.payload.source} local=${delivered}`);
    }
  });
  sock.on("connect", () => {
    relayConnected = true;
    httpError = "";
    log(`relay: connected to owner at ${RELAY_SOCKET}`);
  });
  const retry = () => {
    relayConnected = false;
    if (relaySock === sock) relaySock = null;
    sock.destroy();
    // The owner may have died: first try to take the port ourselves,
    // otherwise reconnect to the socket (possibly a new owner) shortly.
    log("relay: connection lost; retrying");
    tryOwnPort();
    retryTimer = setTimeout(() => {
      if (role !== "owner") becomeRelayClient();
    }, 2000);
  };
  sock.on("error", () => {}); // handled via close below
  sock.on("close", retry);
}

function startRelayServer() {
  if (relayServer) return;
  try {
    fs.unlinkSync(RELAY_SOCKET);
  } catch {}
  relayServer = net.createServer((sock) => {
    relayClients.add(sock);
    log(`relay: sibling connected (${relayClients.size} total)`);
    attachLineReader(sock, (msg) => {
      // Siblings can originate webhooks too (e.g. the webhook_test tool).
      if (msg && msg.type === "webhook" && msg.payload) {
        emitEvent(msg.payload, msg.eventId);
        broadcast({ type: "webhook", eventId: msg.eventId, payload: msg.payload }, sock);
      }
    });
    sock.on("close", () => relayClients.delete(sock));
    sock.on("error", () => relayClients.delete(sock));
  });
  relayServer.on("error", (e) => {
    log("relay server error:", e.message);
    relayServer = null;
  });
  relayServer.listen(RELAY_SOCKET, () => log(`relay: listening on ${RELAY_SOCKET}`));
}

function broadcast(msg, exclude) {
  if (relayClients.size === 0) return;
  const line = JSON.stringify(msg) + "\n";
  for (const sock of relayClients) {
    if (sock === exclude) continue;
    try {
      sock.write(line);
    } catch {}
  }
}

function attachLineReader(sock, onMessage) {
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (e) {
        log("relay: ignoring malformed line");
      }
    }
  });
}

let httpServer = null; // the current (or last) HTTP server, for shutdown cleanup

tryOwnPort();

function shutdown(code) {
  for (const sub of subscriptions.values()) clearInterval(sub.timer);
  subscriptions.clear();
  try {
    httpServer?.close();
  } catch {}
  try {
    relayServer?.close();
    relayClients.forEach((s) => s.destroy());
    if (relaySock) relaySock.destroy();
  } catch {}
  process.exit(code);
}

process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));

log(
  `webhook-events MCP server up (modern 2026-07-28 + legacy); event=${EVENT_NAME} delivery=push; ` +
    `http=http://${HOST}:${PORT}/webhook/<source>; relay=${RELAY_SOCKET}; pid=${process.pid}`
);
