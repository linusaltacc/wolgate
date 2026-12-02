// MCP endpoint: protocol basics, auth, origin check, tool allow-list, and the "never force" rule.
import w, { WolState } from "./.stubbed.mjs";

function mk(extra = {}) {
  const store = new Map();
  const ctx = { storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async () => {} } };
  const env = { API_TOKEN: "tok", DEVICE_SECRET: "dev", SESSION_SECRET: "ses", WEB_PASSWORD: "pw", ...extra };
  const doObj = new WolState(ctx, env);
  env.STATE = { idFromName: () => 1, get: () => doObj };
  return env;
}
const call = (env, body, headers = { Authorization: "Bearer mcp-secret" }, method = "POST") =>
  w.fetch(new Request("https://x/mcp", { method, headers: { "content-type": "application/json", ...headers }, body: method === "POST" ? (typeof body === "string" ? body : JSON.stringify(body)) : undefined }), env);
const rpc = async (env, method, params, id = 1) => (await call(env, { jsonrpc: "2.0", id, method, params })).json();
const tool = async (env, name) => (await rpc(env, "tools/call", { name, arguments: {} })).result;
const hmac = async (k, m) => { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(m)))].map(b => b.toString(16).padStart(2, "0")).join(""); };
let n = 0;
async function poll(env, body) { const nc = (++n).toString(16).padStart(16, "0"); const sig = await hmac("dev", "poll|" + nc + "|" + body);
  return (await (await w.fetch(new Request("https://x/device/poll", { method: "POST", headers: { "X-Nonce": nc, "X-Sig": sig }, body }), env)).text()); }
let fails = 0;
const check = (name, cond, extra = "") => { console.log((cond ? "PASS  " : "FAIL  ") + name + (extra ? "  " + extra : "")); if (!cond) fails++; };
const text = r => r.content[0].text;

// ---- disabled / auth / origin ----
let env = mk();
check("no MCP_TOKEN -> endpoint is invisible (404)", (await call(env, {}, {})).status === 404);
env = mk({ MCP_TOKEN: "mcp-secret" });
let r = await call(env, null, {}, "GET");
check("GET -> 405 with Allow: POST (no stream)", r.status === 405 && r.headers.get("Allow") === "POST");
r = await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, {});
check("no credentials -> 401 + WWW-Authenticate", r.status === 401 && /Bearer/.test(r.headers.get("WWW-Authenticate")));
check("wrong token -> 401", (await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer nope" })).status === 401);
check("the REST API token does not work on /mcp", (await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer tok" })).status === 401);
for (const [label, hdr] of [["bare token (no scheme)", "mcp-secret"], ["lowercase scheme", "bearer mcp-secret"], ["extra spaces", "  Bearer   mcp-secret  "]]) {
  check("auth accepted: " + label, (await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: hdr })).status === 200);
}
for (const [label, hdr] of [["wrong bare token", "nope"], ["scheme only", "Bearer"], ["Bearer + wrong token", "Bearer mcp-secrett"], ["Basic scheme with the right token", "Basic mcp-secret"]]) {
  check("auth rejected: " + label, (await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: hdr })).status === 401);
}
check("browser Origin refused by default (403)", (await call(env, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer mcp-secret", Origin: "https://evil.example" })).status === 403);
const envO = mk({ MCP_TOKEN: "mcp-secret", MCP_ALLOWED_ORIGINS: "https://app.example, https://b.example" });
check("allow-listed Origin accepted", (await call(envO, { jsonrpc: "2.0", id: 1, method: "ping" }, { Authorization: "Bearer mcp-secret", Origin: "https://b.example" })).status === 200);
check("oversized body -> 413", (await call(env, "x".repeat(70000))).status === 413);

// ---- protocol ----
let j = await rpc(env, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
check("initialize echoes a supported version", j.result.protocolVersion === "2025-06-18" && j.result.serverInfo.name === "wolgate" && j.result.capabilities.tools);
j = await rpc(env, "initialize", { protocolVersion: "1999-01-01" });
check("initialize with unknown version -> server's newest supported", j.result.protocolVersion === "2025-11-25");
r = await call(env, { jsonrpc: "2.0", method: "notifications/initialized" });
check("notification -> 202, empty body", r.status === 202 && (await r.text()) === "");
check("ping -> {}", JSON.stringify((await rpc(env, "ping")).result) === "{}");
check("unknown method -> -32601", (await rpc(env, "resources/list")).error.code === -32601);
check("invalid JSON -> -32700", (await (await call(env, "{nope")).json()).error.code === -32700);
check("not JSON-RPC -> -32600", (await (await call(env, { hello: 1 })).json()).error.code === -32600);
let b = await (await call(env, [{ jsonrpc: "2.0", id: 1, method: "ping" }, { jsonrpc: "2.0", id: 2, method: "tools/list" }, { jsonrpc: "2.0", method: "notifications/initialized" }])).json();
check("batch returns one reply per request, none for notifications", Array.isArray(b) && b.length === 2 && b[1].result.tools.length > 0);
check("batch of only notifications -> 202", (await call(env, [{ jsonrpc: "2.0", method: "notifications/initialized" }])).status === 202);
check("empty batch -> -32600", (await (await call(env, [])).json()).error.code === -32600);

// ---- tools: defaults ----
j = await rpc(env, "tools/list");
const names = j.result.tools.map(t => t.name);
check("default tools: status, wake, cancel (no shutdown)", JSON.stringify(names) === JSON.stringify(["get_pc_status", "wake_pc", "cancel_pc_shutdown"]), names.join(","));
check("every tool has a schema and annotations", j.result.tools.every(t => t.inputSchema.type === "object" && t.annotations && typeof t.annotations.readOnlyHint === "boolean"));
check("status is read-only", j.result.tools.find(t => t.name === "get_pc_status").annotations.readOnlyHint === true);
check("shutdown_pc not callable when not enabled (-32602)", (await rpc(env, "tools/call", { name: "shutdown_pc", arguments: {} })).error.code === -32602);
check("unknown tool -> -32602", (await rpc(env, "tools/call", { name: "rm_rf", arguments: {} })).error.code === -32602);
let t = await tool(env, "get_pc_status");
check("status while the relay is offline says so", !t.isError && /unknown/.test(text(t)) && /OFFLINE/.test(text(t)), JSON.stringify(text(t)).slice(0, 80));
t = await tool(env, "wake_pc"); check("wake_pc queues", !t.isError && /queued/i.test(text(t)));
t = await tool(env, "wake_pc"); check("wake_pc twice -> already queued, not an error", !t.isError && /already queued/.test(text(t)));
const st = await (await w.fetch(new Request("https://x/api/status", { headers: { Authorization: "Bearer tok" } }), env)).json();
check("event log records the source as mcp", st.log.some(e => /wake requested via mcp/.test(e.m)));

// ---- shutdown: opt-in, never forced ----
const envS = mk({ MCP_TOKEN: "mcp-secret", MCP_TOOLS: "status,wake,shutdown,cancel" });
check("shutdown_pc listed when enabled", (await rpc(envS, "tools/list")).result.tools.some(x => x.name === "shutdown_pc" && x.annotations.destructiveHint === true));
t = await tool(envS, "shutdown_pc"); check("shutdown with the relay offline -> isError", t.isError === true && /relay/.test(text(t)));
await poll(envS, "online=1&rssi=-50&up=5");
r = await (await call(envS, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "shutdown_pc", arguments: { force: true } } })).json();
check("shutdown_pc only files a request that needs approval", !r.result.isError && /human has to approve/.test(text(r.result)));
check("nothing is sent to the ESP before approval", (await poll(envS, "online=1&rssi=-50&up=9")) === "N");
check("a second request is told one is already waiting", /already waiting/.test(text(await tool(envS, "shutdown_pc"))));
const lg = await w.fetch(new Request("https://x/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) }), envS);
const ck = lg.headers.get("Set-Cookie").split(";")[0];
const ap = await (await w.fetch(new Request("https://x/api/shutdown/approve", { method: "POST", headers: { "content-type": "application/json", Cookie: ck }, body: "{}" }), envS)).json();
check("a human approves through the web session", ap.ok === true);
const out = await poll(envS, "online=1&rssi=-50&up=10");
check("force argument is ignored: ESP receives S:<id>:0", /^S:[0-9a-f]{8}:0$/.test(out), out);
t = await tool(envS, "cancel_pc_shutdown"); check("cancel while a command is in flight -> try again", !t.isError && /still being delivered/.test(text(t)));
await poll(envS, "online=1&up=15&sack=" + out.split(":")[1] + "&sres=scheduled:60");
t = await tool(envS, "cancel_pc_shutdown"); check("cancel queues once the shutdown is acknowledged", /Cancel sent/.test(text(t)));
check("cancel reaches the ESP as C:<id>", /^C:[0-9a-f]{8}$/.test(await poll(envS, "online=1&up=20")));
console.log(fails ? "\n" + fails + " FAILED" : "\nall passed"); process.exit(fails ? 1 : 0);
