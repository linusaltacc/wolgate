// A Durable Object that stored state with an older key name for the PC status must keep working.
import w, { WolState } from "./.stubbed.mjs";
const old = {   // shape saved by an earlier version: the PC status lived under another key
  pending: null, lastWake: { id: "aa", ts: Date.now() - 5000, source: "web", deliveredAt: Date.now() - 4000 }, esp: { lastSeen: Date.now(), rssi: -50, up: 9 },
  oldname: { online: true, since: Date.now() - 60000 }, notify: null, log: [{ t: Date.now() - 1000, m: "something happened" }],
  login: { fails: 0, lockUntil: 0 },
};
const store = new Map([["s", old]]);
const ctx = { storage: { get: async k => store.get(k), put: async (k, v) => store.set(k, structuredClone(v)), setAlarm: async () => {} } };
const env = { API_TOKEN: "tok", DEVICE_SECRET: "dev", SESSION_SECRET: "ses", WEB_PASSWORD: "pw", MCP_TOKEN: "m", STATE: null };
const doObj = new WolState(ctx, env); env.STATE = { idFromName: () => 1, get: () => doObj };
let fails = 0; const check = (n, c, x = "") => { console.log((c ? "PASS  " : "FAIL  ") + n + (x ? "  " + x : "")); if (!c) fails++; };
const st = await (await w.fetch(new Request("https://x/api/status", { headers: { Authorization: "Bearer tok" } }), env)).json();
check("old stored state still loads: PC online carried over", st.pc && st.pc.online === true && st.pc.sinceS >= 59, JSON.stringify(st.pc));
check("old log and last wake preserved", st.log.length === 1 && st.lastWake && st.lastWake.source === "web");
const saved = store.get("s");
await w.fetch(new Request("https://x/api/wake", { method: "POST", headers: { Authorization: "Bearer tok", "content-type": "application/json" }, body: "{}" }), env);
check("after a write the legacy key is gone from storage", !("oldname" in store.get("s")) && store.get("s").pc.online === true);
const r = await (await w.fetch(new Request("https://x/mcp", { method: "POST", headers: { Authorization: "Bearer m", "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_pc_status", arguments: {} } }) }), env)).json();
check("MCP status works on migrated state", !r.result.isError && /PC: online/.test(r.result.content[0].text), r.result.content[0].text.split("\n")[0]);
console.log(fails ? "\n" + fails + " FAILED" : "\nall passed"); process.exit(fails ? 1 : 0);
