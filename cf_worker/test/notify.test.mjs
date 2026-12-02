// The PC's answer to a shutdown (refused / scheduled / off) must reach a human even when no Telegram chat started it.
import w, { WolState } from "./.stubbed.mjs";
const sent = [];
globalThis.fetch = async (url, init) => { const b = JSON.parse(init.body); sent.push({ chat: String(b.chat_id), text: b.text }); return new Response("{}"); };
const store = new Map();
const ctx = { storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, v), setAlarm: async () => {} } };
const env = { API_TOKEN: "tok", DEVICE_SECRET: "dev", SESSION_SECRET: "ses", WEB_PASSWORD: "pw", TELEGRAM_BOT_TOKEN: "bot", TELEGRAM_ALLOWED_IDS: "42,43", TELEGRAM_WEBHOOK_SECRET: "wh" };
const doObj = new WolState(ctx, env); env.STATE = { idFromName: () => 1, get: () => doObj };
const f = (path, opts = {}) => w.fetch(new Request("https://x" + path, opts), env);
const hmac = async (k, m) => { const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(k), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]); return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(m)))].map(b => b.toString(16).padStart(2, "0")).join(""); };
let n = 0; async function poll(body) { const nc = (++n).toString(16).padStart(16, "0"); const sig = await hmac("dev", "poll|" + nc + "|" + body); return (await f("/device/poll", { method: "POST", headers: { "X-Nonce": nc, "X-Sig": sig }, body })).text(); }
const lg = await f("/api/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: "pw" }) });
const WEB = { "content-type": "application/json", Cookie: lg.headers.get("Set-Cookie").split(";")[0] };
const B = { Authorization: "Bearer tok", "content-type": "application/json" };
const post = (path, h, b = {}) => f(path, { method: "POST", headers: h, body: JSON.stringify(b) }).then(r => r.json());
const tg = (id, text) => f("/telegram/webhook", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "wh" }, body: JSON.stringify({ message: { text, from: { id }, chat: { id } } }) });
const to = (chat, re) => sent.some(m => m.chat === chat && re.test(m.text));
let fails = 0; const check = (name, cond, extra = "") => { console.log((cond ? "PASS  " : "FAIL  ") + name + (extra ? "  " + extra : "")); if (!cond) fails++; };

await poll("online=1&up=1");
// 1) web click, PC refuses: nobody on Telegram started it
await post("/api/shutdown", WEB); let out = await poll("online=1&up=2");
await poll("online=1&up=3&sack=" + out.split(":")[1] + "&sres=busy:3");
check("web shutdown refused by the PC -> every allowed user is told", to("42", /Refused: 3 login session/) && to("43", /Refused: 3 login session/));
sent.length = 0;
// 2) request by REST token, approved on the web (no chat), PC refuses
await post("/api/shutdown", B); await post("/api/shutdown/approve", WEB); out = await poll("online=1&up=4");
await poll("online=1&up=5&sack=" + out.split(":")[1] + "&sres=busy:2");
check("approved on the web, refused by the PC -> users are told", to("42", /Refused: 2 login session/) && to("43", /Refused: 2/));
sent.length = 0;
// 3) standing approval used by a script, PC accepts, then powers off
await post("/api/shutdown/grant", WEB, { minutes: 30 }); await post("/api/shutdown", B);
check("standing approval use is announced", to("42", /standing approval/));
out = await poll("online=1&up=6"); await poll("online=1&up=7&sack=" + out.split(":")[1] + "&sres=scheduled:60");
check("PC accepting is announced to all allowed users", to("42", /will power off in 60s/) && to("43", /will power off in 60s/));
await poll("online=0&up=8");
check("'The PC is off.' reaches all allowed users", to("42", /The PC is off/) && to("43", /The PC is off/));
sent.length = 0; await poll("online=1&up=9");
// 4) a Telegram-initiated shutdown is answered to that chat only
await tg(42, "/off"); await tg(42, "/confirm"); sent.length = 0;
out = await poll("online=1&up=10"); await poll("online=1&up=11&sack=" + out.split(":")[1] + "&sres=busy:1");
check("a Telegram-initiated request is answered only to that chat", to("42", /Refused/) && !to("43", /Refused/));
console.log(fails ? "\n" + fails + " FAILED" : "\nall passed"); process.exit(fails ? 1 : 0);
