// Shutdown requested by a script (REST token) or an assistant (MCP) only files a request; a human must approve it.
import w, { WolState } from "./.stubbed.mjs";
const store = new Map();
const ctx = { storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async () => {} } };
const env = { API_TOKEN: "tok", DEVICE_SECRET: "dev", SESSION_SECRET: "ses", WEB_PASSWORD: "pw", MCP_TOKEN: "mcp", MCP_TOOLS: "status,wake,shutdown,cancel", TELEGRAM_WEBHOOK_SECRET: "wh", TELEGRAM_ALLOWED_IDS: "42" };
const doObj = new WolState(ctx, env); env.STATE = { idFromName: () => 1, get: () => doObj };
const f = (path, opts = {}) => w.fetch(new Request("https://x" + path, opts), env);
const hmac = async (k, m) => { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(m)))].map(b => b.toString(16).padStart(2, "0")).join(""); };
let n = 0; async function poll(body) { const nc = (++n).toString(16).padStart(16, "0"); const sig = await hmac("dev", "poll|" + nc + "|" + body); return (await f("/device/poll", { method: "POST", headers: { "X-Nonce": nc, "X-Sig": sig }, body })).text(); }
const B = { Authorization: "Bearer tok", "content-type": "application/json" };
const post = async (path, h, body = {}) => { const r = await f(path, { method: "POST", headers: h, body: JSON.stringify(body) }); return { status: r.status, j: await r.json() }; };
const st = async () => (await f("/api/status", { headers: B })).json();
const lg = await f("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
const WEB = { "content-type": "application/json", Cookie: lg.headers.get("Set-Cookie").split(";")[0] };
const tg = (id, text) => f("/telegram/webhook", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "wh" }, body: JSON.stringify({ message: { text, from: { id }, chat: { id } } }) });
const mcp = async (name) => (await (await f("/mcp", { method: "POST", headers: { Authorization: "Bearer mcp", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }) })).json()).result;
let fails = 0; const check = (name, cond, extra = "") => { console.log((cond ? "PASS  " : "FAIL  ") + name + (extra ? "  " + extra : "")); if (!cond) fails++; };

await poll("online=1&rssi=-50&up=1");
let r = await post("/api/shutdown", B, { force: true });
check("REST token: request accepted as 202 approval_required, not queued", r.status === 202 && r.j.reason === "approval_required" && r.j.queued === false, JSON.stringify(r.j));
check("nothing is delivered to the ESP while waiting", (await poll("online=1&up=2")) === "N");
let s = await st(); check("status shows awaiting_approval with the requester", s.shutdown.state === "awaiting_approval" && s.shutdown.awaitingApproval.source === "api");
r = await post("/api/shutdown", B); check("a second request is told one is pending", r.j.reason === "approval_pending");
check("MCP shutdown_pc also just joins the pending request", /already waiting/.test((await mcp("shutdown_pc")).content[0].text));

// who can NOT approve
r = await post("/api/shutdown/approve", B); check("REST token cannot approve (403)", r.status === 403);
r = await post("/api/shutdown/approve", { "content-type": "application/json", Authorization: "Bearer mcp" }); check("MCP token cannot approve (401)", r.status === 401);
r = await post("/api/shutdown/approve", { "content-type": "application/json" }); check("no credentials cannot approve (401)", r.status === 401);
r = await post("/api/shutdown/deny", B); check("REST token cannot deny either (403)", r.status === 403);
await tg(7, "/approve"); check("a stranger on Telegram cannot approve", (await st()).shutdown.state === "awaiting_approval");
check("still nothing delivered", (await poll("online=1&up=3")) === "N");

// who CAN approve: web session
r = await f("/api/shutdown/approve", { method: "POST", headers: { Cookie: WEB.Cookie }, body: "{}" }); check("web approve needs a JSON content-type (415)", r.status === 415);
r = await post("/api/shutdown/approve", WEB); check("signed-in human approves", r.j.ok === true && r.j.queued === true);
let out = await poll("online=1&up=4"); check("ESP now receives the command, NOT forced (S:<id>:0)", /^S:[0-9a-f]{8}:0$/.test(out), out);
await poll("online=1&up=5&sack=" + out.split(":")[1] + "&sres=scheduled:60");
r = await post("/api/shutdown/approve", WEB); check("an approval can be used only once", r.j.ok === false && r.j.reason === "none");

// deny
await poll("online=1&up=6&sack=" + out.split(":")[1] + "&sres=cancelled");   // reset state
await post("/api/shutdown", B);
r = await post("/api/shutdown/deny", WEB); check("web deny clears the request", r.j.ok === true && (await st()).shutdown.state === "refused");
check("denied request delivers nothing", (await poll("online=1&up=7")) === "N");

// Telegram approve / deny
await post("/api/shutdown", B); await tg(42, "/deny");
check("Telegram /deny from an allowed user clears it", (await st()).shutdown.awaitingApproval === null);
await mcp("shutdown_pc"); await tg(42, "/approve");
out = await poll("online=1&up=8"); check("an MCP request approved on Telegram reaches the ESP unforced", /^S:[0-9a-f]{8}:0$/.test(out), out);
await poll("online=1&up=9&sack=" + out.split(":")[1] + "&sres=busy:1");

// humans stay direct; expiry; preconditions
r = await post("/api/shutdown", WEB); check("a signed-in human still shuts down directly", r.j.queued === true);
out = await poll("online=1&up=10"); await poll("online=1&up=11&sack=" + out.split(":")[1] + "&sres=busy:1");
await post("/api/shutdown", B);
doObj.s.approval.ts -= 11 * 60 * 1000;                                    // pretend 11 minutes passed
s = await st(); check("an unanswered request expires after 10 minutes", s.shutdown.awaitingApproval === null && s.shutdown.state !== "awaiting_approval");
r = await post("/api/shutdown/approve", WEB); check("approving an expired request does nothing", r.j.ok === false && r.j.reason === "none");
await poll("online=0&up=12");
r = await post("/api/shutdown", B); check("no request is filed for a PC that is already off", r.j.reason === "off");

console.log(fails ? "\n" + fails + " FAILED" : "\nall passed"); process.exit(fails ? 1 : 0);
