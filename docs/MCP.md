# MCP server

The Worker exposes the PC controls as [Model Context Protocol](https://modelcontextprotocol.io) tools at `POST /mcp`, so an MCP client
(a chat assistant, a CLI agent, an automation platform) can ask "is the PC on?" and "turn it on".

- **Transport:** Streamable HTTP, stateless. One JSON-RPC 2.0 request per `POST`, one JSON reply. No sessions, no server-sent streams.
  `GET` returns `405`.
- **Auth:** a static bearer token in the `Authorization` header (`MCP_TOKEN`). It is **separate** from the REST `API_TOKEN`; neither works on the other's endpoint.
- **Off by default:** until `MCP_TOKEN` is set, `/mcp` answers `404`.
- **Code:** [`cf_worker/src/mcp.js`](../cf_worker/src/mcp.js). Tests: [`cf_worker/test/mcp.test.mjs`](../cf_worker/test/mcp.test.mjs).

## Tools

| Tool | Enabled by default | What it does | Hints sent to the client |
|---|---|---|---|
| `get_pc_status` | yes | PC online/offline/unknown, relay connected or not, shutdown state, last 5 events | read-only |
| `wake_pc` | yes | Queue a Wake-on-LAN. Does nothing if the PC is online or a wake is already queued | idempotent, not destructive |
| `cancel_pc_shutdown` | yes | Cancel a scheduled shutdown | idempotent, not destructive |
| `shutdown_pc` | **no** | **Request** a shutdown. Nothing happens until a human approves it (Telegram `/approve` or the web page, within 10 minutes), unless a human left a one-time standing approval for MCP (`/allowoff mcp 2h`). Then: 60 s delay, refused by the PC while anyone is logged in | **destructive** |

None of the tools takes arguments. `shutdown_pc` can never force: even if a client passes `force`, it is ignored, and the PC's
logged-in-user check always applies. Wake, shutdown and cancel requests are recorded in the event history as `... via mcp`.

Enable the tools you want with `MCP_TOOLS` (comma-separated: `status`, `wake`, `shutdown`, `cancel`):
```
MCP_TOOLS=status,wake,cancel            # default
MCP_TOOLS=status,wake,shutdown,cancel   # also allow shutdown
```

## Set up

1. Add to `cf_worker/secrets.json` (new installs get these from `scripts/gen-secrets.py`):
   ```json
   "MCP_TOKEN": "<48 random hex characters>",
   "MCP_TOOLS": "status,wake,cancel",
   "MCP_ALLOWED_ORIGINS": ""
   ```
   Generate a token with `openssl rand -hex 24`.
2. `cd cf_worker && npx wrangler deploy && scripts/push-secrets.sh` (no Durable Object restart needed: only the Worker changed).
3. In the client, add a remote MCP server:
   - **URL:** `https://<host>/mcp`
   - **Transport:** the default, **Streamable HTTP**. Do not pick the legacy SSE option; the server does not implement it.
   - **Header:** name `Authorization`, value `Bearer <MCP_TOKEN>`. The bare token (`<MCP_TOKEN>` alone) is accepted too, for connector
     forms that put the field's value straight into the header. The scheme word is case-insensitive.
   - Leave OAuth settings empty. Do not use `API_TOKEN` here: it is a different secret and `/mcp` rejects it.

   Verified with a chat app's custom-connector form: default Streamable HTTP plus a static `Authorization` header connected and listed the tools.

Smoke test:
```bash
curl -s -X POST https://<host>/mcp \
  -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -X POST https://<host>/mcp -H "Authorization: Bearer $MCP_TOKEN" -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_pc_status","arguments":{}}}'
```

### Troubleshooting
| Symptom | Cause / fix |
|---|---|
| Client tries `/.well-known/oauth-protected-resource` and fails | No valid token reached the server, so the client fell back to looking for OAuth. Check the header is set on the connector. |
| Every request is `401` even though a header is set | The value is not `MCP_TOKEN`. Common mistakes: the REST `API_TOKEN`, a clipped or extended paste, quotes. See the log line below. |
| "Method not allowed" shown by the client | `GET /mcp` is answered with `405`, which is allowed. If it is the only symptom, the client is probing for a stream and continues; if it is the end of the error, check auth first. |
| Tool list is missing `shutdown_pc` | By design. Add `shutdown` to `MCP_TOOLS` and run `scripts/push-secrets.sh`. |

Rejected requests are logged without revealing any secret. Watch them with `npx wrangler tail wol-gateway --format json` in `cf_worker/`:
```
mcp auth rejected {"header":"present","hadBearerScheme":false,"sentChars":48,"expectedChars":48,"hex":true,"isRestApiToken":true,"quoted":false}
```
`isRestApiToken: true` means the wrong secret was pasted; `sentChars` different from `expectedChars` means a truncated or padded value; `header: "missing"` means the client sent none.

### Which clients can connect
Any client that lets you set a request header on a remote MCP server works: command-line agents, API-level MCP connectors, and chat apps
that expose a "request headers" or "authorization token" field. Some chat apps offer only OAuth or no authentication for custom remote
servers; those cannot use this endpoint until an OAuth layer is added (see Roadmap). Check your client's connector settings.

## Roadmap: sending jobs to the PC (not built)

The goal: an assistant says "run the nightly report on the PC", the PC wakes if needed, runs it, and the result comes back.
Running commands on a machine from an AI client is remote code execution, so the design is deliberately narrow.

**Allow-listed jobs, not a shell.** The PC owns a directory of named jobs (for example `/etc/espoff/jobs.d/nightly-report`: a command line, a
timeout, a working directory, and an optional user to run as). MCP tools only ever pass a job **name** and optional parameters from a
schema the PC defines (strings matched against a regex, never interpolated into a shell). No tool accepts arbitrary commands.

**Flow.**
1. `list_jobs` returns names, descriptions and parameter schemas (read from the PC when it is up, cached by the Worker otherwise).
2. `run_job(name, params)` stores a job request in the Durable Object. If the PC is off it requests a wake first.
3. A small runner on the PC (an extension of espoff, or a sibling service) polls the Worker over outbound HTTPS with a signed request,
   like the ESP8266 does, claims the job, runs it with a timeout and resource limits as an unprivileged user, and uploads exit code, a
   size-limited log tail and optional output files (to R2).
4. `get_job(id)` returns state, exit code and log tail. `cancel_job(id)` stops it.
5. The shutdown logic already refuses while a user is logged in; the runner would also hold a lock while a job runs, so a job is not killed
   by an unrelated shutdown request. After the last job, an optional "power off when idle for N minutes" rule can turn the PC back off.

**Things to settle first.** Per-job approval (some jobs should need a human tap in Telegram before they start), a per-job token scope,
how outputs are returned without leaking secrets to the model, an audit log of who ran what, and whether the runner should be a
separate OAuth-protected MCP surface from the power controls.

## Roadmap: OAuth
For chat apps that only support OAuth for custom remote servers, add an OAuth 2.1 layer in front of `/mcp` (authorization server metadata,
dynamic client registration, a login page protected by the existing web password, short-lived tokens in KV). The tools and the
stateless handler would not change. Cloudflare's OAuth provider library for Workers can supply most of this.
