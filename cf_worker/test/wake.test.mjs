// Wake flow, auth, signed device polls, login lockout and Telegram sender checks.
import w, { WolState } from "./.stubbed.mjs";
const store = new Map();
const ctx = { storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async () => {} } };
const env = { API_TOKEN: "tok", DEVICE_SECRET: "dev", SESSION_SECRET: "ses", WEB_PASSWORD: "pw", TELEGRAM_WEBHOOK_SECRET: "wh", TELEGRAM_ALLOWED_IDS: "42" };
const doObj = new WolState(ctx, env);
env.STATE = { idFromName: () => 1, get: () => doObj };
const f = (path, opts = {}) => w.fetch(new Request("https://x" + path, opts), env);
const hmac = async (k, m) => { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(m)))].map(b => b.toString(16).padStart(2, "0")).join(""); };
const B = { Authorization: "Bearer tok", "content-type": "application/json" };
const J = { "content-type": "application/json" };
let n = 0; const nonce = () => (++n).toString(16).padStart(16, "0");
async function poll(body, sigOverride) {
  const nc = nonce(), sig = sigOverride ?? await hmac("dev", "poll|" + nc + "|" + body);
  const r = await f("/device/poll", { method: "POST", headers: { "X-Nonce": nc, "X-Sig": sig }, body });
  const t = await r.text();
  return { code: r.status, out: t, sigOk: r.headers.get("X-Sig") === await hmac("dev", "resp|" + nc + "|" + t) };
}
const api = async (path, body = {}, h = B) => (await f(path, { method: "POST", headers: h, body: JSON.stringify(body) })).json();
const st = async () => (await f("/api/status", { headers: B })).json();
let fails = 0;
const check = (name, cond, extra = "") => { console.log((cond ? "PASS  " : "FAIL  ") + name + (extra ? "  " + extra : "")); if (!cond) fails++; };

check("page served", (await f("/")).status === 200);
check("status without auth -> 401", (await f("/api/status")).status === 401);
check("status with wrong bearer -> 401", (await f("/api/status", { headers: { Authorization: "Bearer nope" } })).status === 401);
let s = await st(); check("fresh state: relay offline, PC unknown", s.esp.alive === false && s.pc.online === null);
check("wake queues even if relay offline", (await api("/api/wake")).queued === true);
check("second wake -> pending", (await api("/api/wake")).reason === "pending");
check("forged poll -> 403", (await poll("online=0", "00")).code === 403);
check("malformed nonce -> 400", (await f("/device/poll", { method: "POST", headers: { "X-Nonce": "zz", "X-Sig": "00" }, body: "x" })).status === 400);
let p = await poll("online=0&rssi=-50&up=1"); const id = (p.out.match(/^W:([0-9a-f]{8})$/) || [])[1];
check("ESP receives W:<id> with a valid reply signature", !!id && p.sigOk, p.out);
p = await poll("online=0&up=6&ack=" + id); check("ack clears the wake", p.out === "N" && p.sigOk, p.out);
await poll("online=1&up=50&ack=" + id);
s = await st(); check("PC online after heartbeat", s.pc.online === true && s.lastWake && s.lastWake.source === "api");
check("wake while online -> reason online", (await api("/api/wake")).reason === "online");
check("force wake while online is queued", (await api("/api/wake", { force: true })).queued === true);
check("web wake needs JSON content-type", (await f("/api/wake", { method: "POST", headers: { Cookie: "s=1.2" }, body: "{}" })).status === 401);
const lg = await f("/api/login", { method: "POST", headers: J, body: JSON.stringify({ password: "pw" }) });
const cookie = (lg.headers.get("Set-Cookie") || "").split(";")[0];
check("login sets HttpOnly/Secure/Strict cookie", lg.status === 200 && /HttpOnly/.test(lg.headers.get("Set-Cookie")) && /Secure/.test(lg.headers.get("Set-Cookie")) && /SameSite=Strict/.test(lg.headers.get("Set-Cookie")));
check("cookie authenticates /api/status", (await f("/api/status", { headers: { Cookie: cookie } })).status === 200);
check("cookie POST without JSON content-type -> 415", (await f("/api/shutdown", { method: "POST", headers: { Cookie: cookie }, body: "{}" })).status === 415);
for (let i = 0; i < 5; i++) await f("/api/login", { method: "POST", headers: J, body: JSON.stringify({ password: "bad" }) });
check("5 wrong passwords lock login (429), even for the right one", (await f("/api/login", { method: "POST", headers: J, body: JSON.stringify({ password: "pw" }) })).status === 429);
const tg = (id, text, secret = "wh") => f("/telegram/webhook", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": secret }, body: JSON.stringify({ message: { text, from: { id }, chat: { id } } }) });
check("telegram wrong secret -> 403", (await tg(42, "/status", "x")).status === 403);
p = await poll("online=0&up=200"); const id2 = (p.out.match(/W:([0-9a-f]{8})/) || [])[1];
await poll("online=0&up=205&ack=" + id2);                       // clear the earlier forced wake
check("precondition: nothing pending", (await st()).pending === false);
await tg(7, "/wake");
check("telegram stranger cannot queue a wake", (await st()).pending === false);
await tg(42, "/wake");
check("telegram allowed user can queue a wake", (await st()).pending === true);
check("admin restart needs the bearer token", (await f("/api/admin/restart", { method: "POST" })).status === 401);
console.log(fails ? "\n" + fails + " FAILED" : "\nall passed"); process.exit(fails ? 1 : 0);
