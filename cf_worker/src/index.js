// wol-gateway: public front door for waking "PC" through the home ESP8266.
//
//   VPS / scripts --Bearer API_TOKEN--> /api/wake, /api/status
//   You (browser) --password login-->   /  (web UI)
//   Telegram      --webhook-->          /telegram/webhook
//   ESP8266       --HMAC-signed poll--> /device/poll   (outbound from home, no open ports)
//
// All state lives in one Durable Object (WolState).

import { DurableObject } from "cloudflare:workers";
import { handleMcp } from "./mcp.js";

const enc = new TextEncoder();
const MIN = 60 * 1000;
const ESP_ALIVE_MS = 30 * 1000;      // ESP polls every ~5 s
const PENDING_TTL_MS = 5 * MIN;      // drop an undelivered wake after this
const SESSION_SECONDS = 30 * 24 * 3600;
// The ESP8266 polls constantly, so the Durable Object never idles and keeps running old code
// after a deploy. After changing WolState, call POST /api/admin/restart (Bearer token), or bump
// this name (state is transient, losing it is harmless).
const DO_NAME = "v2";
const CMD_TTL_MS = 60 * 1000;       // an undelivered shutdown/cancel command is dropped after this
const APPROVAL_TTL_MS = 10 * 60 * 1000;   // a shutdown requested by a script/assistant waits this long for a human
const GRANT_MIN_MIN = 5, GRANT_MAX_MIN = 12 * 60, GRANT_DEFAULT_MIN = 120;   // standing shutdown approval length, minutes
const isHuman = (source) => source === "web" || source === "telegram";

// ---------- crypto helpers ----------
async function hmacHex(secret, msg) {
  const key = await crypto.subtle.importKey(
    "raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// Compare two secrets without leaking length/prefix; refuses when the secret is unset.
async function tokenEq(given, secret) {
  if (!secret) return false;
  return safeEq(await hmacHex("cmp", given || ""), await hmacHex("cmp", secret));
}

// ---------- http helpers ----------
const SEC_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
};

function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...SEC_HEADERS, ...extra },
  });
}

function getCookie(request, name) {
  const raw = request.headers.get("Cookie") || "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return "";
}

async function authSource(request, env) {
  const h = request.headers.get("Authorization") || "";
  if (h.startsWith("Bearer ") && (await tokenEq(h.slice(7), env.API_TOKEN))) return "api";
  const c = getCookie(request, "s");
  if (c) {
    const [exp, sig] = c.split(".");
    if (exp && sig && Number(exp) > Date.now() / 1000 &&
        (await tokenEq(sig, await hmacHex(env.SESSION_SECRET || "", "sess|" + exp)))) return "web";
  }
  return null;
}

// Cookie-authenticated writes must be JSON (blocks cross-site form posts).
function jsonRequired(request, source) {
  return source !== "web" || (request.headers.get("Content-Type") || "").includes("application/json");
}

function fmtAgo(s) {
  if (s == null) return "never";
  if (s < 90) return s + "s";
  if (s < 5400) return Math.round(s / 60) + "m";
  return Math.round(s / 3600) + "h";
}

// ---------- telegram ----------
async function tgSend(env, chat, text) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  await fetch("https://api.telegram.org/bot" + env.TELEGRAM_BOT_TOKEN + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: chat,
      text,
      reply_markup: { keyboard: [[{ text: "/wake" }, { text: "/status" }]], resize_keyboard: true },
    }),
  }).catch(() => {});
}

function statusText(st) {
  const esp = st.esp.alive ? "ESP8266 connected (" + fmtAgo(st.esp.lastSeenAgoS) + " ago)"
                           : "ESP8266 OFFLINE (last seen " + fmtAgo(st.esp.lastSeenAgoS) + " ago)";
  const pc = st.pc.online === null ? "PC: unknown"
             : st.pc.online ? "PC: ONLINE for " + fmtAgo(st.pc.sinceS)
             : "PC: offline for " + fmtAgo(st.pc.sinceS);
  const gr = st.shutdown.grant ? "\nA one-time shutdown approval is active for " + Math.ceil(st.shutdown.grant.expiresInS / 60) + " more minutes (" + st.shutdown.grant.scope + ")." : "";
  const sd = (st.shutdown.state === "awaiting_approval" ? "\nA shutdown was requested by " + st.shutdown.awaitingApproval.source + " and is waiting for approval (/approve or /deny)."
           : st.shutdown.state === "scheduled" ? "\nShutdown scheduled (send /cancel to abort)." : st.shutdown.pending ? "\nShutdown command pending delivery." : "") + gr;
  return pc + "\n" + esp + (st.pending ? "\nWake request pending delivery." : "") + sd;
}

async function handleTelegram(request, env, stub) {
  const ok = new Response("ok");
  if (!(await tokenEq(request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "", env.TELEGRAM_WEBHOOK_SECRET))) {
    return new Response("forbidden", { status: 403 });
  }
  let u;
  try { u = await request.json(); } catch { return ok; }
  const m = u && u.message;
  if (!m || !m.text || !m.from) return ok;
  const allowed = (env.TELEGRAM_ALLOWED_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!allowed.includes(String(m.from.id))) return ok;       // silently ignore strangers

  const chat = m.chat.id;
  const cmd = m.text.trim().split(/[\s@]/)[0].toLowerCase();
  if (cmd === "/wake") {
    const r = await stub.requestWake("telegram", chat, false);
    if (r.reason === "online") await tgSend(env, chat, "The PC is already online.");
    else if (r.reason === "pending") await tgSend(env, chat, "A wake request is already queued. I'll message you when the PC is up.");
    else await tgSend(env, chat, "Wake queued" + (r.espAlive ? "" : " (ESP8266 is not checking in yet, it will go out when it does)") + ". Booting takes about 40s, I'll message you when the PC is up.");
  } else if (cmd === "/status") {
    await tgSend(env, chat, statusText(await stub.status()));
  } else if (cmd === "/off") {
    const force = /\bforce\b/i.test(m.text);
    const r = await stub.armShutdown(chat, force);
    if (r.reason === "off") await tgSend(env, chat, "The PC is already off.");
    else if (r.reason === "esp_offline") await tgSend(env, chat, "The ESP8266 relay is not connected, so I can't reach the PC.");
    else await tgSend(env, chat, "Power off the PC" + (force ? " even if someone is logged in" : "") + "? Send /confirm within 60 seconds.");
  } else if (cmd === "/confirm") {
    const r = await stub.confirmShutdown(chat);
    if (r.reason === "nothing") await tgSend(env, chat, "Nothing to confirm (it expires after 60s). Send /off first.");
    else if (r.reason === "pending") await tgSend(env, chat, "A shutdown is already queued.");
    else if (!r.queued) await tgSend(env, chat, "Could not queue shutdown: " + r.reason);
    else await tgSend(env, chat, "Shutdown sent to the PC. I'll message you when it is off (or if it refuses).");
  } else if (cmd === "/approve") {
    const r = await stub.approveShutdown("telegram", chat);
    if (r.reason === "none") await tgSend(env, chat, "Nothing is waiting for approval (requests expire after 10 minutes).");
    else if (!r.ok) await tgSend(env, chat, "Could not queue the shutdown: " + r.reason);
    else await tgSend(env, chat, "Approved. Shutdown sent to the PC. I'll message you when it is off (or if it refuses).");
  } else if (cmd === "/deny") {
    const r = await stub.denyShutdown("telegram");
    await tgSend(env, chat, r.ok ? "Denied. The PC stays on." : "Nothing is waiting for approval.");
  } else if (cmd === "/allowoff") {
    const parts = m.text.trim().toLowerCase().split(/\s+/).slice(1);
    const scope = parts.find((x) => ["api", "mcp", "any"].includes(x)) || "any";
    const dur = parts.find((x) => /^\d+(m|h)$/.test(x));
    const minutes = dur ? parseInt(dur, 10) * (dur.endsWith("h") ? 60 : 1) : GRANT_DEFAULT_MIN;
    const r = await stub.grantShutdown("telegram", minutes, scope);
    await tgSend(env, chat, "Approved in advance for " + r.minutes + " minutes (" + (r.scope === "any" ? "any script or assistant" : r.scope) + "). The first shutdown request in that time goes through without asking, once. The PC still refuses if anyone is logged in, waits 60 s, and you can /cancel. Send /revokeoff to withdraw it.");
  } else if (cmd === "/revokeoff") {
    const r = await stub.revokeShutdown("telegram");
    await tgSend(env, chat, r.ok ? "Standing shutdown approval withdrawn." : "No standing approval was active.");
  } else if (cmd === "/cancel") {
    const r = await stub.requestCancel("telegram", chat);
    if (!r.queued) await tgSend(env, chat, r.reason === "pending" ? "Another command is still being delivered, try again in a few seconds." : r.reason === "off" ? "The PC is already off." : "The ESP8266 relay is not connected.");
    else await tgSend(env, chat, "Cancel sent to the PC.");
  } else {
    await tgSend(env, chat, "Commands:\n/wake  power on the PC\n/off  power off the PC (then /confirm)\n/off force  even if someone is logged in\n/approve, /deny  answer a shutdown requested by a script or assistant\n/allowoff [api|mcp|any] [2h]  approve the next script shutdown in advance (once)\n/revokeoff  withdraw that\n/cancel  abort a scheduled shutdown\n/status  current state");
  }
  return ok;
}

// ---------- signed device polls (ESP8266) ----------
// Both devices sign requests with their own secret and a random nonce; replies are
// signed over the same nonce, so forged or replayed replies are rejected by the device.
async function verifyPoll(request, secret) {
  const nonce = request.headers.get("X-Nonce") || "";
  const sig = request.headers.get("X-Sig") || "";
  const body = await request.text();
  if (!secret || !/^[0-9a-f]{16}$/.test(nonce) || body.length > 512) {
    return { err: new Response("bad request", { status: 400 }) };
  }
  if (!safeEq(await hmacHex(secret, "poll|" + nonce + "|" + body), sig)) {
    return { err: new Response("forbidden", { status: 403 }) };
  }
  return { nonce, p: new URLSearchParams(body) };
}

async function signedReply(secret, nonce, out) {
  const rs = await hmacHex(secret, "resp|" + nonce + "|" + out);
  return new Response(out, { headers: { "Content-Type": "text/plain", "X-Sig": rs, "Cache-Control": "no-store" } });
}

async function devicePoll(request, env, stub) {
  const v = await verifyPoll(request, env.DEVICE_SECRET);
  if (v.err) return v.err;
  const r = await stub.poll({
    online: v.p.get("online") === "1",
    rssi: parseInt(v.p.get("rssi") || "0", 10) || 0,
    up: parseInt(v.p.get("up") || "0", 10) || 0,
    ack: (v.p.get("ack") || "").slice(0, 16),
    sack: (v.p.get("sack") || "").slice(0, 16),
    sres: (v.p.get("sres") || "").slice(0, 40),
  });
  const parts = [];
  if (r.wake) parts.push("W:" + r.wake);
  if (r.cmd) parts.push((r.cmd.type === "off" ? "S:" : "C:") + r.cmd.id + (r.cmd.type === "off" ? ":" + (r.cmd.force ? 1 : 0) : ""));
  return signedReply(env.DEVICE_SECRET, v.nonce, parts.length ? parts.join(",") : "N");
}

// ---------- router ----------
async function route(request, env, stub) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/" && method === "GET") {
    return new Response(PAGE, { headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      ...SEC_HEADERS } });
  }
  if (path === "/device/poll" && method === "POST") return devicePoll(request, env, stub);
  if (path === "/telegram/webhook" && method === "POST") return handleTelegram(request, env, stub);
  if (path === "/mcp") return handleMcp(request, env, stub, tokenEq);

  if (path === "/api/login" && method === "POST") {
    if (await stub.loginLocked()) return json({ error: "too many attempts, try later" }, 429);
    let pw = "";
    try { pw = (await request.json()).password || ""; } catch {}
    const ok = await tokenEq(pw, env.WEB_PASSWORD);
    await stub.loginResult(ok);
    if (!ok) return json({ error: "wrong password" }, 401);
    const exp = Math.floor(Date.now() / 1000) + SESSION_SECONDS;
    const sig = await hmacHex(env.SESSION_SECRET || "", "sess|" + exp);
    return json({ ok: true }, 200, {
      "Set-Cookie": `s=${exp}.${sig}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${SESSION_SECONDS}` });
  }
  if (path === "/api/logout" && method === "POST") {
    return json({ ok: true }, 200, { "Set-Cookie": "s=; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=0" });
  }

  if (path === "/api/status" && method === "GET") {
    if (!(await authSource(request, env))) return json({ error: "unauthorized" }, 401);
    return json(await stub.status());
  }
  if (path === "/api/wake" && method === "POST") {
    const src = await authSource(request, env);
    if (!src) return json({ error: "unauthorized" }, 401);
    if (!jsonRequired(request, src)) return json({ error: "content-type must be application/json" }, 415);
    let force = false;
    try { force = !!(await request.json()).force; } catch {}
    return json(await stub.requestWake(src, null, force));
  }
  if (path === "/api/shutdown" && method === "POST") {
    const src = await authSource(request, env);
    if (!src) return json({ error: "unauthorized" }, 401);
    if (!jsonRequired(request, src)) return json({ error: "content-type must be application/json" }, 415);
    let force = false;
    try { force = !!(await request.json()).force; } catch {}
    if (src === "api") force = false;          // scripts/VPS can never override the busy guard
    const r = await stub.requestShutdown(src, null, force);   // scripts only create a request; a human approves it
    return json(r, r.reason === "approval_required" ? 202 : 200);
  }
  if ((path === "/api/shutdown/grant" || path === "/api/shutdown/revoke") && method === "POST") {
    const src = await authSource(request, env);
    if (!src) return json({ error: "unauthorized" }, 401);
    if (src !== "web") return json({ error: "a standing approval needs a signed-in human session" }, 403);
    if (!jsonRequired(request, src)) return json({ error: "content-type must be application/json" }, 415);
    let b = {};
    try { b = await request.json(); } catch {}
    return json(path.endsWith("/grant") ? await stub.grantShutdown("web", Number(b.minutes), b.scope) : await stub.revokeShutdown("web"));
  }
  if ((path === "/api/shutdown/approve" || path === "/api/shutdown/deny") && method === "POST") {
    const src = await authSource(request, env);
    if (!src) return json({ error: "unauthorized" }, 401);
    if (src !== "web") return json({ error: "approval needs a signed-in human session" }, 403);
    if (!jsonRequired(request, src)) return json({ error: "content-type must be application/json" }, 415);
    return json(path.endsWith("/approve") ? await stub.approveShutdown("web", null) : await stub.denyShutdown("web"));
  }
  if (path === "/api/admin/restart" && method === "POST") {
    const h = request.headers.get("Authorization") || "";
    if (!(h.startsWith("Bearer ") && (await tokenEq(h.slice(7), env.API_TOKEN)))) return json({ error: "unauthorized" }, 401);
    try { await stub.restart(); } catch {}             // abort() makes the call throw; that's expected
    return json({ ok: true });
  }
  if (path === "/api/shutdown/cancel" && method === "POST") {
    const src = await authSource(request, env);
    if (!src) return json({ error: "unauthorized" }, 401);
    if (!jsonRequired(request, src)) return json({ error: "content-type must be application/json" }, 415);
    return json(await stub.requestCancel(src, null));
  }
  return json({ error: "not found" }, 404);
}

export default {
  async fetch(request, env) {
    const stub = env.STATE.get(env.STATE.idFromName(DO_NAME));
    try {
      return await route(request, env, stub);
    } catch (e) {
      console.error("unhandled", e && e.stack || e);
      return json({ error: "internal error" }, 500);
    }
  },
};

// ---------- state ----------
export class WolState extends DurableObject {
  async load() {
    if (!this.s) {
      this.s = (await this.ctx.storage.get("s")) || {
        pending: null, lastWake: null, esp: null,
        pc: { online: false, since: 0 }, notify: null,
        log: [], login: { fails: 0, lockUntil: 0 },
      };
    }
    if (!this.s.pc) {
      // State saved by an earlier version kept the PC's status under a different key. Move it to "pc".
      const legacy = Object.keys(this.s).find((k) => k !== "pc" && this.s[k] && typeof this.s[k] === "object" && "online" in this.s[k] && "since" in this.s[k]);
      this.s.pc = legacy ? this.s[legacy] : { online: false, since: 0 };
      if (legacy) delete this.s[legacy];
    }
    for (const k of ["cmd", "lastCmd", "confirm", "notifyOff", "approval", "grant"]) if (!(k in this.s)) this.s[k] = null;
    if (!this.s.shutdown) this.s.shutdown = { state: "none", ts: 0 };
    return this.s;
  }
  async save() { await this.ctx.storage.put("s", this.s); }
  addLog(s, m) {
    s.log.push({ t: Date.now(), m });
    if (s.log.length > 30) s.log.splice(0, s.log.length - 30);
  }

  async requestWake(source, chat, force) {
    const s = await this.load();
    const now = Date.now();
    const espAlive = !!(s.esp && now - s.esp.lastSeen < ESP_ALIVE_MS);
    if (!force && espAlive && s.pc.online) return { queued: false, reason: "online", espAlive };

    if (chat) s.notify = { chat, ts: now };
    if (s.pending && now - s.pending.ts < PENDING_TTL_MS) {
      await this.save();
      if (s.notify) await this.ctx.storage.setAlarm(now + 3 * MIN);
      return { queued: false, reason: "pending", espAlive };
    }
    s.pending = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 8), ts: now, source };
    this.addLog(s, "wake requested via " + source);
    await this.save();
    if (s.notify) await this.ctx.storage.setAlarm(now + 3 * MIN);
    return { queued: true, id: s.pending.id, espAlive };
  }

  async restart() { this.ctx.abort("restart requested"); }

  espAlive(s, now) { return !!(s.esp && now - s.esp.lastSeen < ESP_ALIVE_MS); }

  // ---- shutdown (relayed by the ESP8266 over the LAN, 60 s delay enforced by the PC) ----
  async armShutdown(chat, force) {
    const s = await this.load(), now = Date.now();
    if (!this.espAlive(s, now)) return { ok: false, reason: "esp_offline" };
    if (!s.pc.online) return { ok: false, reason: "off" };
    s.confirm = { chat, force: !!force, ts: now };
    await this.save();
    return { ok: true };
  }
  async confirmShutdown(chat) {
    const s = await this.load();
    const c = s.confirm;
    if (!c || c.chat !== chat || Date.now() - c.ts > 60 * 1000) return { queued: false, reason: "nothing" };
    s.confirm = null;
    await this.save();
    return this.requestShutdown("telegram", chat, c.force);
  }
  async queueCmd(type, source, chat, force) {
    const s = await this.load(), now = Date.now();
    if (!this.espAlive(s, now)) return { queued: false, reason: "esp_offline" };
    if (!s.pc.online) return { queued: false, reason: "off" };
    if (s.cmd && now - s.cmd.ts < CMD_TTL_MS) return { queued: false, reason: "pending" };
    s.cmd = { id: crypto.randomUUID().replace(/-/g, "").slice(0, 8), type, force: !!force, ts: now, source, chat: chat || null };
    this.addLog(s, (type === "off" ? "shutdown" : "cancel") + " requested via " + source + (force ? " (force)" : ""));
    await this.save();
    return { queued: true, id: s.cmd.id };
  }
  // A human (web click, Telegram /off + /confirm) shuts down directly. Anything else (REST token, MCP) only files a
  // request that a human has to approve.
  async requestShutdown(source, chat, force) {
    if (isHuman(source)) return this.queueCmd("off", source, chat, force);
    const s = await this.load(), now = Date.now();
    if (!this.espAlive(s, now)) return { queued: false, reason: "esp_offline" };
    if (!s.pc.online) return { queued: false, reason: "off" };
    const g = s.grant;
    if (g && now < g.expiresAt && (g.scope === "any" || g.scope === source)) {
      // A human approved the next script/assistant shutdown in advance. Use it once; never forced.
      const r = await this.queueCmd("off", source, null, false);
      if (!r.queued) return r;
      s.grant = null;
      this.addLog(s, "standing approval used by " + source);
      await this.save();
      await this.notifyApprovers("A shutdown was requested by " + source + " under your standing approval. The PC powers off in about a minute unless someone is logged in. Send /cancel to stop it.");
      return { ...r, approvedBy: "standing approval" };
    }
    if (s.approval && now - s.approval.ts < APPROVAL_TTL_MS) return { queued: false, reason: "approval_pending", expiresInS: Math.round((APPROVAL_TTL_MS - (now - s.approval.ts)) / 1000) };
    if (s.cmd && now - s.cmd.ts < CMD_TTL_MS) return { queued: false, reason: "pending" };
    s.approval = { source, ts: now };
    this.addLog(s, "shutdown requested via " + source + ", waiting for approval");
    await this.save();
    await this.notifyApprovers("A shutdown of the PC was requested by " + source + ". Send /approve to allow it (the PC still refuses if anyone is logged in) or /deny. It expires in 10 minutes.");
    return { queued: false, reason: "approval_required", expiresInS: APPROVAL_TTL_MS / 1000 };
  }
  async notifyApprovers(text) {
    const ids = (this.env.TELEGRAM_ALLOWED_IDS || "").split(",").map((x) => x.trim()).filter(Boolean);
    for (const id of ids) await tgSend(this.env, id, text);
  }
  // A human approves the next script/assistant shutdown in advance (one use, time limited, optionally limited to api or mcp).
  async grantShutdown(by, minutes, scope) {
    const s = await this.load(), now = Date.now();
    const mins = Math.max(GRANT_MIN_MIN, Math.min(GRANT_MAX_MIN, Math.round(Number.isFinite(minutes) && minutes > 0 ? minutes : GRANT_DEFAULT_MIN)));
    const sc = ["api", "mcp", "any"].includes(scope) ? scope : "any";
    s.grant = { expiresAt: now + mins * MIN, scope: sc, by };
    this.addLog(s, "standing shutdown approval granted via " + by + " for " + sc + ", " + mins + " min");
    await this.save();
    return { ok: true, minutes: mins, scope: sc };
  }
  async revokeShutdown(by) {
    const s = await this.load();
    if (!s.grant) return { ok: false, reason: "none" };
    s.grant = null;
    this.addLog(s, "standing shutdown approval withdrawn via " + by);
    await this.save();
    return { ok: true };
  }
  async approveShutdown(by, chat) {
    const s = await this.load(), now = Date.now(), a = s.approval;
    if (!a || now - a.ts >= APPROVAL_TTL_MS) { if (a) { s.approval = null; await this.save(); } return { ok: false, reason: "none" }; }
    s.approval = null;
    this.addLog(s, "shutdown approved via " + by + " (requested by " + a.source + ")");
    await this.save();
    const r = await this.queueCmd("off", by, chat, false);       // approved shutdowns are never forced
    return r.queued ? { ok: true, queued: true, id: r.id } : { ok: false, reason: r.reason };
  }
  async denyShutdown(by) {
    const s = await this.load(), a = s.approval;
    if (!a) return { ok: false, reason: "none" };
    s.approval = null;
    s.shutdown = { state: "refused", ts: Date.now() };
    this.addLog(s, "shutdown request from " + a.source + " denied via " + by);
    await this.save();
    return { ok: true };
  }
  requestCancel(source, chat) { return this.queueCmd("cancel", source, chat, false); }

  async cmdResult(s, c, res) {
    const now = Date.now();
    const i = res.indexOf(":");
    const kind = i < 0 ? res : res.slice(0, i);
    const detail = i < 0 ? "" : res.slice(i + 1);
    // Reply to whoever asked on Telegram; otherwise (web, script, standing approval) tell every allowed Telegram user.
    const say = (t) => (c.chat ? tgSend(this.env, c.chat, t) : this.notifyApprovers(t));
    switch (kind) {
      case "scheduled":
        s.shutdown = { state: "scheduled", ts: now };
        s.notifyOff = { chat: c.chat, ts: now };
        this.addLog(s, "The PC accepted shutdown, powering off in " + detail + "s");
        await say("The PC will power off in " + detail + "s. Send /cancel to abort.");
        break;
      case "busy":
        s.shutdown = { state: "refused", ts: now };
        this.addLog(s, "PC refused shutdown: " + detail + " login session(s) active");
        await say("Refused: " + detail + " login session(s) active on the PC. Use /off force to override.");
        break;
      case "abort":
        s.shutdown = { state: "refused", ts: now }; s.notifyOff = null;
        this.addLog(s, "shutdown aborted: " + detail + " login session(s) appeared");
        await say("Shutdown aborted: " + detail + " login session(s) appeared during the delay.");
        break;
      case "cancelled":
        s.shutdown = { state: "cancelled", ts: now }; s.notifyOff = null;
        this.addLog(s, "shutdown cancelled");
        await say("Shutdown cancelled.");
        break;
      case "none":
        this.addLog(s, "cancel: nothing was scheduled");
        await say("Nothing was scheduled on the PC.");
        break;
      case "noreply":
        s.shutdown = { state: "failed", ts: now };
        this.addLog(s, "The PC did not answer the shutdown command");
        await say("The PC did not answer. Is espoff installed and running on the PC, and is its firewall open to the ESP8266?");
        break;
      case "failed":
        s.shutdown = { state: "failed", ts: now }; s.notifyOff = null;
        this.addLog(s, "PC could not power off");
        await say("The PC accepted the shutdown but could not power off. Check 'journalctl -u espoff' on the PC.");
        break;
      case "timesync":
        this.addLog(s, "shutdown not sent: ESP8266 clock not synced");
        await say("The ESP8266 clock is not synced yet, try again in a minute.");
        break;
      default:
        this.addLog(s, "shutdown result: " + res);
        await say("Unexpected result from the relay: " + res);
    }
  }

  async poll(p) {
    const s = await this.load();
    const now = Date.now();
    s.esp = { lastSeen: now, rssi: p.rssi, up: p.up };
    if (!s.pc.since || p.online !== s.pc.online) {
      s.pc.since = now;
      this.addLog(s, p.online ? "PC came online" : "PC went offline");
    }
    s.pc.online = p.online;

    if (s.pending && p.ack === s.pending.id) {
      s.lastWake = { ...s.pending, deliveredAt: now };
      this.addLog(s, "wake delivered to ESP8266 (" + s.pending.source + ")");
      s.pending = null;
    } else if (s.pending && now - s.pending.ts > PENDING_TTL_MS) {
      this.addLog(s, "wake request expired undelivered");
      s.pending = null;
    }

    if (p.sack) {
      const c = s.cmd && s.cmd.id === p.sack ? s.cmd : s.lastCmd && s.lastCmd.id === p.sack ? s.lastCmd : null;
      if (c) {
        if (s.cmd && s.cmd.id === c.id) { s.lastCmd = s.cmd; s.cmd = null; }
        await this.cmdResult(s, c, p.sres || "");
      }
    }
    if (s.grant && now >= s.grant.expiresAt) { this.addLog(s, "standing shutdown approval expired unused"); s.grant = null; }
    if (s.approval && now - s.approval.ts >= APPROVAL_TTL_MS) { this.addLog(s, "shutdown approval request expired"); s.approval = null; }
    if (s.cmd && now - s.cmd.ts > CMD_TTL_MS) { this.addLog(s, "command expired undelivered"); s.cmd = null; }
    if (!p.online && s.notifyOff) {
      if (now - s.notifyOff.ts < 10 * MIN) {
        s.shutdown = { state: "done", ts: now };
        if (s.notifyOff.chat) await tgSend(this.env, s.notifyOff.chat, "The PC is off.");
        else await this.notifyApprovers("The PC is off.");
      }
      s.notifyOff = null;
    }

    if (p.online && s.notify) {
      if (now - s.notify.ts < 10 * MIN) await tgSend(this.env, s.notify.chat, "The PC is online.");
      s.notify = null;
    }
    await this.save();
    return { wake: s.pending ? s.pending.id : "", cmd: s.cmd ? { id: s.cmd.id, type: s.cmd.type, force: s.cmd.force } : null };
  }

  async alarm() {
    const s = await this.load();
    if (!s.notify) return;
    const espAlive = !!(s.esp && Date.now() - s.esp.lastSeen < ESP_ALIVE_MS);
    await tgSend(this.env, s.notify.chat, espAlive
      ? "The PC did not come online within 3 minutes. Check power, cable and BIOS."
      : "The ESP8266 is not checking in, so the wake could not be delivered. Check its power/WiFi.");
    s.notify = null;
    await this.save();
  }

  async status() {
    const s = await this.load();
    const now = Date.now();
    const alive = !!(s.esp && now - s.esp.lastSeen < ESP_ALIVE_MS);
    return {
      esp: { alive, lastSeenAgoS: s.esp ? Math.round((now - s.esp.lastSeen) / 1000) : null, rssi: s.esp ? s.esp.rssi : null },
      pc: { online: alive ? s.pc.online : null, sinceS: s.pc.since ? Math.round((now - s.pc.since) / 1000) : null },
      pending: !!s.pending,
      shutdown: {
        state: s.approval && now - s.approval.ts < APPROVAL_TTL_MS ? "awaiting_approval" : s.shutdown.state,
        ageS: s.shutdown.ts ? Math.round((now - s.shutdown.ts) / 1000) : null, pending: !!s.cmd,
        grant: s.grant && now < s.grant.expiresAt ? { scope: s.grant.scope, expiresInS: Math.round((s.grant.expiresAt - now) / 1000) } : null,
        awaitingApproval: s.approval && now - s.approval.ts < APPROVAL_TTL_MS ? { source: s.approval.source, expiresInS: Math.round((APPROVAL_TTL_MS - (now - s.approval.ts)) / 1000) } : null,
      },
      lastWake: s.lastWake ? { agoS: Math.round((now - s.lastWake.ts) / 1000), source: s.lastWake.source } : null,
      log: s.log.slice(-10).reverse().map((e) => ({ agoS: Math.round((now - e.t) / 1000), m: e.m })),
    };
  }

  async loginLocked() { const s = await this.load(); return Date.now() < s.login.lockUntil; }
  async loginResult(ok) {
    const s = await this.load();
    if (ok) s.login.fails = 0;
    else if (++s.login.fails >= 5) { s.login.lockUntil = Date.now() + 5 * MIN; s.login.fails = 0; }
    await this.save();
  }
}

// ---------- web UI ----------
const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Wake PC</title>
<style>
:root{color-scheme:light dark;--bg:#f4f5f7;--fg:#15171a;--card:#fff;--mut:#6b7280;--ok:#16a34a;--bad:#dc2626;--off:#9ca3af;--acc:#2563eb;--line:#e5e7eb}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e8eaed;--card:#181b21;--mut:#8b93a1;--off:#4b5563;--acc:#3b82f6;--line:#272b33}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:16px;background:var(--bg);color:var(--fg);font:16px system-ui,sans-serif}
main{width:min(100%,380px);background:var(--card);border-radius:16px;padding:26px;box-shadow:0 2px 12px #0002}
h1{margin:0 0 16px;font-size:22px}
.row{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid var(--line);font-size:15px}
.row:last-of-type{border:0}.dot{width:10px;height:10px;border-radius:50%;background:var(--off);flex:none}.dot.on{background:var(--ok)}.dot.bad{background:var(--bad)}
.lbl{flex:1}.val{color:var(--mut);font-size:14px}
button{width:100%;margin-top:16px;padding:14px;border:0;border-radius:10px;background:var(--acc);color:#fff;font-size:17px;font-weight:600;cursor:pointer}
button:disabled{opacity:.5}button.ghost2{background:transparent;color:var(--bad);border:1px solid var(--bad);margin-top:10px}button.ghost{background:transparent;color:var(--mut);font-size:14px;margin-top:8px;padding:8px;font-weight:400}
input{width:100%;padding:12px;border-radius:8px;border:1px solid var(--off);background:transparent;color:inherit;font-size:16px}
#msg{min-height:22px;margin-top:12px;color:var(--mut);font-size:14px;text-align:center}
ul{list-style:none;margin:14px 0 0;padding:0;font-size:13px;color:var(--mut)}li{padding:3px 0}
.hide{display:none}
</style></head><body><main>
<section id="login" class="hide">
<h1>PC</h1>
<input id="pw" type="password" placeholder="Password" autocomplete="current-password">
<button id="go">Sign in</button><div id="lmsg" style="min-height:22px;margin-top:12px;color:var(--bad);font-size:14px;text-align:center"></div>
</section>
<section id="app" class="hide">
<h1>PC</h1>
<div class="row"><span id="d1" class="dot"></span><span class="lbl">PC</span><span id="v1" class="val">…</span></div>
<div class="row"><span id="d2" class="dot"></span><span class="lbl">Wake relay (ESP8266)</span><span id="v2" class="val">…</span></div>
<button id="wake">Wake PC</button>
<button id="off" class="ghost2">Shut down PC</button><button id="cancel" class="ghost hide">Cancel shutdown</button><div id="msg"></div>
<div id="grantbox" style="margin-top:12px;font-size:14px;color:var(--mut)"><span id="grantt"></span> <select id="gmin" style="padding:6px;border-radius:6px;background:transparent;color:inherit;border:1px solid var(--off)"><option value="30">30 min</option><option value="60">1 h</option><option value="120" selected>2 h</option><option value="360">6 h</option><option value="720">12 h</option></select> <button id="grant" class="ghost" style="width:auto;margin:0;padding:6px 10px">Pre-approve one script shutdown</button><button id="revoke" class="ghost hide" style="width:auto;margin:0;padding:6px 10px">Withdraw</button></div>
<div id="appr" class="hide" style="margin-top:12px;padding:12px;border:1px solid var(--bad);border-radius:10px;font-size:14px"><div id="apprt" style="margin-bottom:8px"></div><button id="yes" style="margin-top:0">Approve shutdown</button><button id="no" class="ghost">Deny</button></div>
<ul id="log"></ul>
<button class="ghost" id="out">Sign out</button>
</section>
<script>
const $=function(i){return document.getElementById(i)};
const ago=function(s){return s==null?'never':s<90?s+'s':s<5400?Math.round(s/60)+'m':Math.round(s/3600)+'h'};
function show(w){$('login').className=w==='login'?'':'hide';$('app').className=w==='app'?'':'hide'}
function call(path,method,body){return fetch(path,{method:method||'GET',credentials:'same-origin',headers:{'content-type':'application/json'},body:body?JSON.stringify(body):undefined})}
async function refresh(){
  let r;try{r=await call('/api/status')}catch(e){return}
  if(r.status===401){show('login');return}
  show('app');const j=await r.json();
  const a=j.pc.online;
  $('d1').className='dot'+(a===true?' on':a===false?' bad':'');
  $('v1').textContent=a===null?'unknown':(a?'online ':'offline ')+ago(j.pc.sinceS);
  $('d2').className='dot'+(j.esp.alive?' on':' bad');
  $('v2').textContent=j.esp.alive?'connected':'offline (seen '+ago(j.esp.lastSeenAgoS)+' ago)';
  $('off').disabled=(a!==true)||j.shutdown.state==='scheduled';
  const gr=j.shutdown.grant;
  $('grantt').textContent=gr?('A script may shut the PC down once, for '+Math.ceil(gr.expiresInS/60)+' more min.'):'';
  $('gmin').className=gr?'hide':'';$('grant').className=gr?'ghost hide':'ghost';$('revoke').className=gr?'ghost':'ghost hide';
  const ap=j.shutdown.awaitingApproval;$('appr').className=ap?'':'hide';
  if(ap)$('apprt').textContent='A shutdown was requested by '+ap.source+'. Approve it? (expires in '+Math.ceil(ap.expiresInS/60)+' min)';
  $('cancel').className='ghost'+(j.shutdown.state==='scheduled'&&a===true?'':' hide');
  const ul=$('log');ul.textContent='';
  j.log.forEach(function(e){const li=document.createElement('li');li.textContent=ago(e.agoS)+' ago  '+e.m;ul.appendChild(li)});
}
$('go').onclick=async function(){
  $('lmsg').textContent='';
  const r=await call('/api/login','POST',{password:$('pw').value});
  if(r.ok){$('pw').value='';refresh()}else{$('lmsg').textContent=r.status===429?'Too many attempts, wait a few minutes':'Wrong password'}
};
$('pw').addEventListener('keydown',function(e){if(e.key==='Enter')$('go').click()});
$('wake').onclick=async function(){
  $('wake').disabled=true;$('msg').textContent='Sending…';
  try{const r=await call('/api/wake','POST',{});const j=await r.json();
    $('msg').textContent=!r.ok?'Failed':j.queued?'Wake queued. Boot takes about 40s.':j.reason==='online'?'Already online.':j.reason==='pending'?'Already queued.':'Done';
  }catch(e){$('msg').textContent='Request failed'}
  setTimeout(function(){$('wake').disabled=false},3000);setTimeout(refresh,2000);
};
$('off').onclick=async function(){
  if(!confirm('Power off the PC in about a minute? It refuses if anyone is logged in.'))return;
  $('off').disabled=true;$('msg').textContent='Sending…';
  try{const r=await call('/api/shutdown','POST',{});const j=await r.json();
    $('msg').textContent=!r.ok?'Failed':j.queued?'Shutdown sent. PC confirms within a few seconds.':j.reason==='off'?'Already off.':j.reason==='pending'?'A command is already being delivered.':j.reason==='esp_offline'?'Relay offline.':'Done';
  }catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,8000);
};
$('grant').onclick=async function(){
  if(!confirm('Let the next shutdown request from a script or assistant go through once, without asking again? The PC still refuses if anyone is logged in.'))return;
  try{const r=await call('/api/shutdown/grant','POST',{minutes:Number($('gmin').value)});const j=await r.json();$('msg').textContent=j.ok?'Pre-approved for '+j.minutes+' minutes (one use).':'Could not set it'}catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,500);
};
$('revoke').onclick=async function(){
  try{await call('/api/shutdown/revoke','POST',{});$('msg').textContent='Pre-approval withdrawn.'}catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,500);
};
$('yes').onclick=async function(){
  try{const r=await call('/api/shutdown/approve','POST',{});const j=await r.json();$('msg').textContent=j.ok?'Approved. The PC confirms within a few seconds.':'Could not approve ('+(j.reason||r.status)+')'}catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,3000);
};
$('no').onclick=async function(){
  try{await call('/api/shutdown/deny','POST',{});$('msg').textContent='Denied. The PC stays on.'}catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,1500);
};
$('cancel').onclick=async function(){
  try{const r=await call('/api/shutdown/cancel','POST',{});const j=await r.json();$('msg').textContent=j.queued?'Cancel sent.':'Could not cancel';}catch(e){$('msg').textContent='Request failed'}
  setTimeout(refresh,6000);
};
$('out').onclick=async function(){await call('/api/logout','POST',{});show('login')};
refresh();setInterval(function(){if(!$('app').classList.contains('hide'))refresh()},5000);
</script></main></body></html>`;
