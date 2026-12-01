#!/usr/bin/env node
/**
 * End-to-end protocol test for webhook-events MCP server, run WITHOUT OpenCode.
 * Phase A speaks the MODERN 2026-07-28 era like OpenCode does: `server/discover`
 * probe, then per-request JSON-RPC, exactly the SEP-3415 push flow OpenCode
 * implements (active/heartbeat/event notifications, _meta.subscriptionId).
 * Phase B verifies the legacy `initialize` handshake still works (dual-era).
 */
import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "server.mjs");
const PORT = 7798; // don't collide with the opencode service's instance on 7799
const RELAY_SOCKET = "/tmp/opencode/webhook-mcp-test.sock";
const SUB_META = "io.modelcontextprotocol/subscriptionId";

function makeClient(extraEnv = {}) {
  const proc = spawn(process.execPath, [SERVER], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      WEBHOOK_PORT: String(PORT),
      WEBHOOK_HOST: "127.0.0.1",
      WEBHOOK_RELAY_SOCKET: RELAY_SOCKET,
      ...extraEnv,
    },
  });
  const notifications = [];
  const pending = new Map();
  let nextId = 0;
  let buf = "";
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      } else if (msg.method) {
        notifications.push(msg);
      }
    }
  });
  proc.stderr.setEncoding("utf8");
  proc.stderr.on("data", (d) => process.stderr.write("[server] " + d));
  return {
    proc,
    notifications,
    rpc(method, params = {}, { timeoutMs = 5000 } = {}) {
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, resolve);
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
        setTimeout(() => {
          if (pending.has(id)) {
            pending.delete(id);
            reject(new Error(`timeout waiting for reply to ${method} (id=${id})`));
          }
        }, timeoutMs);
      });
    },
    rawRequest(id, method, params = {}) {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    },
    notifyClient(method, params = {}) {
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    },
    expectNotification(method, { since = 0, timeoutMs = 6000, filter } = {}) {
      return new Promise((resolve, reject) => {
        const t = setInterval(() => {
          const found = notifications.slice(since).find((n) => n.method === method && (!filter || filter(n)));
          if (found) {
            clearInterval(t);
            clearTimeout(timer);
            resolve(found);
          }
        }, 25);
        const timer = setTimeout(() => {
          clearInterval(t);
          reject(new Error(`timeout waiting for ${method}`));
        }, timeoutMs);
      });
    },
  };
}

const results = [];
function check(name, cond, extra = "") {
  results.push({ name, ok: !!cond });
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond && extra ? ` — ${extra}` : extra && !cond ? ` — ${extra}` : ""}`);
}

try {
  console.log("== PHASE A: modern era (2026-07-28) ==");
  const c = makeClient();

  const discover = await c.rpc("server/discover", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "protocol-test", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  const dr = discover.result || {};
  check("discover: resultType complete", dr.resultType === "complete");
  check("discover: supportedVersions includes 2026-07-28", (dr.supportedVersions || []).includes("2026-07-28"), JSON.stringify(dr.supportedVersions));
  check("discover: events extension declared", !!dr.capabilities?.extensions?.["io.modelcontextprotocol/events"], JSON.stringify(dr.capabilities));
  check("discover: ttlMs + cacheScope present", typeof dr.ttlMs === "number" && typeof dr.cacheScope === "string");

  console.log("== tools (modern result shape) ==");
  const tools = await c.rpc("tools/list", {});
  check("tools/list: has ttlMs + cacheScope (required by 2026 codec)", typeof tools.result?.ttlMs === "number" && tools.result?.cacheScope === "public" || tools.result?.cacheScope === "private", JSON.stringify({ ttlMs: tools.result?.ttlMs, cacheScope: tools.result?.cacheScope }));
  const names = (tools.result?.tools || []).map((t) => t.name);
  check("tools/list: webhook_info + webhook_test", names.includes("webhook_info") && names.includes("webhook_test"), names.join(","));

  console.log("== events/list ==");
  const list = await c.rpc("events/list", {});
  const ev = list.result?.events?.[0];
  check("events/list: webhook.received", ev?.name === "webhook.received");
  check("events/list: delivery includes push", (ev?.delivery || []).includes("push"), JSON.stringify(ev?.delivery));
  check("events/list: payload fields all typed primitives", (() => {
    const props = Object.values(ev?.payloadSchema?.properties || {});
    return props.length === 5 && props.every((p) => p.type === "string");
  })());

  console.log("== events/stream: two subscriptions (all + filtered) ==");
  const STREAM_ALL = 100;
  const STREAM_GH = 101;
  c.rawRequest(STREAM_ALL, "events/stream", { name: "webhook.received", arguments: {} });
  c.rawRequest(STREAM_GH, "events/stream", { name: "webhook.received", arguments: { source: "github" } });
  const activeAll = await c.expectNotification("notifications/events/active", {
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_ALL,
  });
  const activeGh = await c.expectNotification("notifications/events/active", {
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_GH,
  });
  check("active: sent for stream(ALL)", activeAll.params?._meta?.[SUB_META] === STREAM_ALL);
  check("active: heartbeatMs granted (required int > 0)", activeGh.params?.heartbeatMs === 30000, String(activeGh.params?.heartbeatMs));
  check("active: cursor null (no replay)", activeAll.params?.cursor === null);

  console.log("== unknown event name → error ==");
  const bad = await c.rpc("events/stream", { name: "nope.notreal" });
  check("events/stream: unknown name rejected", bad.error?.code === -32602, JSON.stringify(bad.error));

  console.log("== HTTP webhook → event delivery ==");
  const sinceA = c.notifications.length;
  const res1 = await fetch(`http://127.0.0.1:${PORT}/webhook/github`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-github-delivery": "test-delivery-1" },
    body: JSON.stringify({ action: "opened", pr: 42 }),
  });
  const body1 = await res1.json();
  check("POST /webhook/github: 200", res1.status === 200, `status=${res1.status}`);
  check("POST response: delivered=2", body1.delivered === 2, JSON.stringify(body1));
  const evtAll = await c.expectNotification("notifications/events/event", {
    since: sinceA,
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_ALL,
  });
  const evtGh = await c.expectNotification("notifications/events/event", {
    since: sinceA,
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_GH,
  });
  check("event: name=webhook.received", evtAll.params?.name === "webhook.received");
  check("event: ISO-8601 timestamp", new Date(evtAll.params?.timestamp).toISOString() === evtAll.params?.timestamp, evtAll.params?.timestamp);
  check("event: data.source=github", evtAll.params?.data?.source === "github");
  check("event: body is raw text (JSON string)", (() => { try { return JSON.parse(evtAll.params.data.body).pr === 42; } catch { return false; } })());
  check("event: headers JSON string parseable", (() => { try { return JSON.parse(evtAll.params.data.headers)["x-github-delivery"] === "test-delivery-1"; } catch { return false; } })());
  check("event: filtered stream got it too", evtGh.params?.data?.source === "github");
  check("event: cursor null", evtAll.params?.cursor === null);
  check("event data JSON < 16KiB (OpenCode limit)", JSON.stringify(evtAll.params).length < 16384, `${JSON.stringify(evtAll.params).length} bytes`);

  console.log("== source filter: non-matching source ==");
  const sinceB = c.notifications.length;
  const res2 = await fetch(`http://127.0.0.1:${PORT}/webhook/other?foo=bar`, {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "plain text body",
  });
  const body2 = await res2.json();
  check("POST /webhook/other: delivered=1 (only ALL stream)", body2.delivered === 1, JSON.stringify(body2));
  const evtOther = await c.expectNotification("notifications/events/event", { since: sinceB });
  check("event: raw string body kept", evtOther.params?.data?.body === "plain text body");
  check("event: query JSON string parsed", (() => { try { return JSON.parse(evtOther.params.data.query).foo === "bar"; } catch { return false; } })());
  await sleep(300);
  const leak = c.notifications
    .slice(sinceB)
    .filter((n) => n.method === "notifications/events/event" && n.params?._meta?.[SUB_META] === STREAM_GH);
  check("filtered stream did NOT receive source=other", leak.length === 0, `got ${leak.length}`);

  console.log("== tools/call ==");
  const tt = await c.rpc("tools/call", { name: "webhook_test", arguments: { source: "github", body: '{"hello":"world"}' } });
  check("tools/call: content array + resultType", Array.isArray(tt.result?.content) && tt.result?.resultType === "complete");
  const ttData = JSON.parse(tt.result?.content?.[0]?.text || "{}");
  check("webhook_test: delivered=2", ttData.delivered === 2, JSON.stringify(ttData));
  const info = await c.rpc("tools/call", { name: "webhook_info", arguments: {} });
  const infoData = JSON.parse(info.result?.content?.[0]?.text || "{}");
  check("webhook_info: reports 2 subscriptions", infoData.subscriptions?.length === 2);
  check("webhook_info: httpUp", infoData.httpUp === true);

  console.log("== cancellation ==");
  c.notifyClient("notifications/cancelled", { requestId: STREAM_ALL });
  await sleep(300);
  check("no response sent for cancelled request (spec)", !c.notifications.some((n) => n.id === STREAM_ALL));
  const tt2 = await c.rpc("tools/call", { name: "webhook_test", arguments: { source: "github" } });
  const tt2Data = JSON.parse(tt2.result?.content?.[0]?.text || "{}");
  check("after cancel: delivered=1", tt2Data.delivered === 1, JSON.stringify(tt2Data));

  console.log("== heartbeat ==");
  const STREAM_HB = 102;
  c.rawRequest(STREAM_HB, "events/stream", { name: "webhook.received", arguments: {}, heartbeatMs: 5000 });
  await c.expectNotification("notifications/events/active", {
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_HB,
  });
  const hb = await c.expectNotification("notifications/events/heartbeat", {
    timeoutMs: 9000,
    filter: (n) => n.params?._meta?.[SUB_META] === STREAM_HB,
  });
  check("heartbeat: sent after ~5s idle on new stream", !!hb.params);

  console.log("== healthz ==");
  const hz = await fetch(`http://127.0.0.1:${PORT}/healthz`);
  const hzBody = await hz.json();
  check("GET /healthz: 200", hz.status === 200, JSON.stringify(hzBody));

  c.proc.kill("SIGTERM");
  await sleep(300);

  console.log("== PHASE B: legacy initialize (dual-era back-compat) ==");
  const l = makeClient();
  const init = await l.rpc("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "protocol-test", version: "1.0.0" },
  });
  check("legacy initialize: answered", init.result?.protocolVersion === "2025-11-25", init.result?.protocolVersion);
  check("legacy initialize: events extension declared", !!init.result?.capabilities?.extensions?.["io.modelcontextprotocol/events"]);
  const llist = await l.rpc("events/list", {});
  check("legacy events/list works", llist.result?.events?.[0]?.name === "webhook.received");
  l.proc.kill("SIGTERM");
  await sleep(300);

  console.log("== PHASE C: cross-process relay (owner + sibling) ==");
  // Clean slate: remove any stale socket + ensure the port is free.
  try { fs.unlinkSync(RELAY_SOCKET); } catch {}
  const owner = makeClient(); // first spawn: wins the TCP port
  await owner.rpc("tools/list", {}); // wait for it to be up
  await sleep(300);
  const sib = makeClient({ WEBHOOK_RELAY_SOCKET: RELAY_SOCKET }); // second spawn: EADDRINUSE → relay client
  await sib.rpc("tools/list", {});
  await sleep(500); // let the sibling connect to the owner's relay socket

  const oInfo = JSON.parse((await owner.rpc("tools/call", { name: "webhook_info" })).result.content[0].text);
  const sInfo = JSON.parse((await sib.rpc("tools/call", { name: "webhook_info" })).result.content[0].text);
  check("owner role: owner, httpUp", oInfo.role === "owner" && oInfo.httpUp === true, JSON.stringify({ role: oInfo.role, httpUp: oInfo.httpUp }));
  check("sibling role: relay, not httpUp", sInfo.role === "relay" && sInfo.httpUp === false, JSON.stringify({ role: sInfo.role, httpUp: sInfo.httpUp }));
  check("sibling: connected to relay", sInfo.relayConnected === true);
  check("owner: sees 1 relay peer", oInfo.relayPeers === 1, String(oInfo.relayPeers));

  // Subscribe ONLY on the sibling (the port-less process) — the production failure mode.
  const SIB_STREAM = 200;
  sib.rawRequest(SIB_STREAM, "events/stream", { name: "webhook.received", arguments: {} });
  await sib.expectNotification("notifications/events/active", {
    filter: (n) => n.params?._meta?.[SUB_META] === SIB_STREAM,
  });
  const sinceC = sib.notifications.length;
  const resC = await fetch(`http://127.0.0.1:${PORT}/webhook/github`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ relayed: true }),
  });
  const bodyC = await resC.json();
  check("owner POST: 202 + relayed=1", resC.status === 202 && bodyC.relayed === 1, JSON.stringify(bodyC));
  const evtC = await sib.expectNotification("notifications/events/event", { since: sinceC });
  check("relay: sibling stream got the webhook event", (() => { try { return JSON.parse(evtC.params.data.body).relayed === true; } catch { return false; } })());

  // Owner dies → sibling must take over the TCP port (self-healing).
  owner.proc.kill("SIGKILL");
  await sleep(4000); // sibling notices socket drop, retries the port
  const sInfo2 = JSON.parse((await sib.rpc("tools/call", { name: "webhook_info" })).result.content[0].text);
  check("self-heal: sibling became owner", sInfo2.role === "owner" && sInfo2.httpUp === true, JSON.stringify({ role: sInfo2.role, httpUp: sInfo2.httpUp }));
  const sinceD = sib.notifications.length;
  const resD = await fetch(`http://127.0.0.1:${PORT}/webhook/github`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ after: "takeover" }),
  });
  const bodyD = await resD.json();
  check("takeover: webhook served by new owner, delivered=1", resD.status === 200 && bodyD.delivered === 1, JSON.stringify(bodyD));
  const evtD = await sib.expectNotification("notifications/events/event", {
    since: sinceD,
    timeoutMs: 4000,
  });
  check("takeover: subscription still live on new owner", evtD.params?.data?.source === "github");
  sib.proc.kill("SIGTERM");
  try { fs.unlinkSync(RELAY_SOCKET); } catch {}
} catch (e) {
  check("uncaught test step", false, e.message);
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}
