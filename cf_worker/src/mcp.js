// Stateless MCP server (JSON-RPC 2.0 over Streamable HTTP, POST only) for wolgate.
//
// Exposes the PC controls as MCP tools so an MCP client (a chat assistant, a CLI agent) can call them.
// There are no sessions and no server-sent streams: every request is answered with one JSON body.
//
// Safe by default:
//   - disabled (404) until the MCP_TOKEN secret is set
//   - bearer-token auth, compared in constant time
//   - requests carrying an Origin header are refused unless listed in MCP_ALLOWED_ORIGINS
//   - shutdown is OFF unless MCP_TOOLS lists it; `force` can never be passed through MCP
//   - tool results contain only fixed wolgate strings, never free text from other sources

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MAX_BODY = 64 * 1024;
const DEFAULT_TOOLS = "status,wake,cancel";

const NO_ARGS = { type: "object", properties: {}, additionalProperties: false };

const ok = (t) => ({ content: [{ type: "text", text: t }], isError: false });
const bad = (t) => ({ content: [{ type: "text", text: t }], isError: true });

function describeStatus(st) {
  const pc = st.pc.online === null ? "unknown (the relay is offline, so the PC state cannot be read)"
           : st.pc.online ? "online" : "offline";
  const relay = st.esp.alive ? "connected" : "OFFLINE";
  const sd = st.shutdown.state === "awaiting_approval" ? "a shutdown was requested and is waiting for a human to approve it"
           : st.shutdown.state === "scheduled" ? "a shutdown is scheduled and the PC will power off shortly"
           : st.shutdown.pending ? "a shutdown command is being delivered"
           : st.shutdown.state === "refused" ? "none in progress (the last request was refused because someone is logged in)"
           : st.shutdown.state === "failed" ? "none in progress (the last request failed)"
           : "none in progress";
  const recent = st.log.slice(0, 5).map((e) => `  ${e.agoS}s ago: ${e.m}`).join("\n");
  return `PC: ${pc}\nRelay: ${relay}\nShutdown: ${sd}${st.pending ? "\nA wake request is waiting to be delivered." : ""}${st.shutdown.grant ? "\nA human has pre-approved one shutdown request for the next " + Math.ceil(st.shutdown.grant.expiresInS / 60) + " minutes." : ""}\nRecent events:\n${recent || "  none"}`;
}

// name -> definition. `key` is the short name used in MCP_TOOLS.
const TOOLS = {
  status: {
    name: "get_pc_status",
    title: "Get PC status",
    description: "Report whether the home PC is online or offline, whether the relay that can wake it is connected, and the last few events. Read-only.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (stub) => ok(describeStatus(await stub.status())),
  },
  wake: {
    name: "wake_pc",
    title: "Wake the PC",
    description: "Power on the home PC with Wake-on-LAN. Safe to repeat: it does nothing if the PC is already online or a wake is already queued. The PC takes about 40 seconds to boot; call get_pc_status to confirm.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (stub) => {
      const r = await stub.requestWake("mcp", null, false);
      if (r.queued) return ok("Wake request queued. The relay picks it up within about 5 seconds and the PC takes about 40 seconds to boot. Call get_pc_status to confirm it is online.");
      if (r.reason === "online") return ok("The PC is already online.");
      if (r.reason === "pending") return ok("A wake request is already queued.");
      return bad("Could not queue a wake request.");
    },
  },
  shutdown: {
    name: "shutdown_pc",
    title: "Request a PC shutdown (needs human approval)",
    description: "Request a shutdown of the home PC. This only files a request: nothing happens until a human approves it in Telegram or on the web page (it expires after 10 minutes). If approved, the PC still refuses while anyone is logged in, powers off after a 60 second delay, and the shutdown can be cancelled with cancel_pc_shutdown. Check get_pc_status to see where the request stands.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: async (stub) => {
      const r = await stub.requestShutdown("mcp", null, false);   // never forced
      if (r.reason === "approval_required") return ok("Shutdown requested. Nothing has been powered off: a human has to approve it in Telegram or on the web page, and the request expires in 10 minutes. Call get_pc_status to see whether it was approved.");
      if (r.reason === "approval_pending") return ok("A shutdown request is already waiting for a human to approve it.");
      if (r.approvedBy) return ok("Shutdown sent under a human's standing approval. The PC refuses if anyone is logged in; otherwise it powers off after a 60 second delay. Call get_pc_status to see the outcome, or cancel_pc_shutdown to abort.");
      if (r.queued) return ok("Shutdown command sent. The PC refuses while anyone is logged in; otherwise it powers off after a 60 second delay. Call get_pc_status in a few seconds to see the outcome, or cancel_pc_shutdown to abort.");
      if (r.reason === "off") return ok("The PC is already off.");
      if (r.reason === "pending") return ok("Another command is still being delivered. Try again in a few seconds.");
      if (r.reason === "esp_offline") return bad("The relay is not connected, so the PC cannot be reached.");
      return bad("Could not queue the shutdown.");
    },
  },
  cancel: {
    name: "cancel_pc_shutdown",
    title: "Cancel a scheduled shutdown",
    description: "Cancel a shutdown that was scheduled and has not happened yet. Has no effect if nothing is scheduled.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: async (stub) => {
      const r = await stub.requestCancel("mcp", null);
      if (r.queued) return ok("Cancel sent. Call get_pc_status in a few seconds to confirm.");
      if (r.reason === "off") return ok("The PC is already off.");
      if (r.reason === "pending") return ok("Another command is still being delivered. Try again in a few seconds.");
      if (r.reason === "esp_offline") return bad("The relay is not connected, so the PC cannot be reached.");
      return bad("Could not queue the cancel.");
    },
  },
};

function enabledTools(env) {
  const keys = (env.MCP_TOOLS || DEFAULT_TOOLS).split(",").map((s) => s.trim()).filter(Boolean);
  return keys.filter((k) => TOOLS[k]).map((k) => TOOLS[k]);
}

const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });
const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });

async function dispatch(msg, env, stub) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return rpcError(msg && msg.id, -32600, "Invalid request");
  const isRequest = msg.id !== undefined && typeof msg.method === "string";
  if (!isRequest) return null;                       // notifications and client responses need no reply
  const { id, method, params } = msg;

  switch (method) {
    case "initialize": {
      const asked = params && params.protocolVersion;
      return rpcResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "wolgate", title: "wolgate", version: "1.0.0" },
        instructions: "Controls one home PC. Use get_pc_status first. wake_pc powers it on (about 40 s to boot). Shutdown, if enabled, is refused while anyone is logged in.",
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: enabledTools(env).map(({ name, title, description, annotations }) => ({ name, title, description, inputSchema: NO_ARGS, annotations })) });
    case "tools/call": {
      const tool = enabledTools(env).find((t) => params && t.name === params.name);
      if (!tool) return rpcError(id, -32602, "Unknown tool: " + String(params && params.name).slice(0, 60));
      try {
        return rpcResult(id, await tool.run(stub));
      } catch (e) {
        console.error("mcp tool error", e && e.stack || e);
        return rpcResult(id, bad("Internal error while running the tool."));
      }
    }
    default:
      return rpcError(id, -32601, "Method not found");
  }
}

// Accepts "Bearer <token>" (any capitalisation) or the bare token, because some connector forms put the field's value
// straight into the Authorization header without adding the scheme. The token itself is always required.
function presentedToken(header) {
  const t = header.trim();
  const m = /^bearer\s+(.+)$/i.exec(t);
  return m ? m[1].trim() : t;
}

export async function handleMcp(request, env, stub, tokenEq) {
  if (!env.MCP_TOKEN) return new Response("not found", { status: 404 });          // endpoint is off until a token is set
  if (request.method !== "POST") return new Response("method not allowed", { status: 405, headers: { Allow: "POST" } });

  const origin = request.headers.get("Origin");
  if (origin) {
    const allowed = (env.MCP_ALLOWED_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
    if (!allowed.includes(origin)) return new Response("forbidden origin", { status: 403 });
  }
  const h = request.headers.get("Authorization") || "";
  if (!(await tokenEq(presentedToken(h), env.MCP_TOKEN))) {
    // Log only the SHAPE of the header (never its value) so a misconfigured client can be diagnosed with `wrangler tail`.
    const sent = presentedToken(h);
    console.warn("mcp auth rejected " + JSON.stringify({
      header: h ? "present" : "missing",
      hadBearerScheme: /^bearer\s/i.test(h.trim()),
      sentChars: sent.length, expectedChars: env.MCP_TOKEN.length,
      hex: /^[0-9a-f]+$/i.test(sent),
      isRestApiToken: !!env.API_TOKEN && (await tokenEq(sent, env.API_TOKEN)),
      quoted: /^["']|["']$/.test(sent),
    }));
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401, headers: { "Content-Type": "application/json", "WWW-Authenticate": 'Bearer realm="wolgate"' } });
  }

  const raw = await request.text();
  if (raw.length > MAX_BODY) return new Response("payload too large", { status: 413 });
  let body;
  try { body = JSON.parse(raw); } catch { return reply(rpcError(null, -32700, "Parse error")); }

  const batch = Array.isArray(body);
  const msgs = batch ? body : [body];
  if (batch && msgs.length === 0) return reply(rpcError(null, -32600, "Invalid request"));
  const out = [];
  for (const m of msgs) {
    const r = await dispatch(m, env, stub);
    if (r) out.push(r);
  }
  if (out.length === 0) return new Response(null, { status: 202 });
  return reply(batch ? out : out[0]);
}

const reply = (obj) => new Response(JSON.stringify(obj), {
  status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
