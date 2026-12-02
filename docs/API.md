# API reference

Base URL: `https://wol-gateway.<subdomain>.workers.dev` (the Worker). All responses are JSON with `Cache-Control: no-store`
unless noted. There are two ways to authenticate a caller:

| Method | How | Use for |
|---|---|---|
| **Bearer token** | `Authorization: Bearer <API_TOKEN>` (`API_TOKEN` in `cf_worker/secrets.json`) | servers, scripts |
| **Web session** | `POST /api/login` sets a 30-day `s` cookie (`HttpOnly; Secure; SameSite=Strict`) | the web UI |

Writes made with the cookie **must** send `Content-Type: application/json`, otherwise `415`. Bearer callers are marked `source: "api"`
and can **never force** a shutdown.

## Endpoints

### `GET /`
The web UI (single HTML page, strict CSP). No auth needed to load; the page asks for the password.

### `POST /api/login` / `POST /api/logout`
```http
POST /api/login        {"password": "<WEB_PASSWORD>"}   -> 200 {"ok":true} + Set-Cookie  | 401 wrong | 429 locked
POST /api/logout       {}                               -> 200 (clears the cookie)
```
Five wrong passwords lock **all** logins for 5 minutes.

### `GET /api/status`  (Bearer or cookie)
```json
{
  "esp":      { "alive": true, "lastSeenAgoS": 2, "rssi": -45 },
  "pc":       { "online": true, "sinceS": 1928 },
  "pending":  false,
  "shutdown": { "state": "none", "ageS": null, "pending": false },
  "lastWake": { "agoS": 1978, "source": "telegram" },
  "log":      [ { "agoS": 1928, "m": "PC came online" } ]
}
```
- `esp.alive`: the ESP8266 polled within the last 30 s. If false, `pc.online` is `null` (unknown, not "off").
- `pc.online`: result of the ESP8266's last ICMP ping of the PC (cached up to 10 s). `sinceS` = seconds since it last changed.
- `pending`: a wake request is waiting for the ESP8266 to pick it up.
- `shutdown.state`: `none` | `scheduled` (PC accepted, powering off within the delay) | `refused` (logins active, or aborted) |
  `cancelled` | `done` (the PC went offline after being scheduled) | `failed`. `shutdown.pending`: a command is queued for the ESP8266.
- `log`: up to the last 10 events, newest first.

### `POST /api/wake`  (Bearer or cookie)
Body optional: `{"force": true}` sends a wake even if the PC is believed to be online.
```
200 {"queued": true,  "id": "ab12cd34", "espAlive": true}
200 {"queued": false, "reason": "online" | "pending", "espAlive": true}
```
`espAlive:false` still queues (valid for 5 min); the ESP8266 acts when it reconnects.

### `POST /api/shutdown`  (Bearer or cookie)
Body optional: `{"force": true}`, **honoured only for cookie (web) callers**.

The two kinds of caller are treated differently:
- **Signed-in human (cookie):** the command is sent straight away. The web page asks for confirmation first.
- **Script (Bearer token) or MCP assistant:** this only files a **request**. Nothing is sent to the PC until a human approves it
  (see below). The request expires after 10 minutes, and an approved request is never forced.
```
200 {"queued": true,  "id": "..."}                                   (cookie caller)
202 {"queued": false, "reason": "approval_required", "expiresInS": 600}   (Bearer caller: waiting for a human)
200 {"queued": false, "reason": "esp_offline" | "off" | "pending" | "approval_pending"}
```
Follow it in `/api/status`: `shutdown.state` is `awaiting_approval` (with `shutdown.awaitingApproval.source` and `expiresInS`), then
`scheduled` or `refused` once approved, or it returns to its previous state if denied or expired. When approved, the PC powers off
after the delay (default 60 s) unless cancelled or a login appears.

### `POST /api/shutdown/grant` and `POST /api/shutdown/revoke`  (cookie only)
A human approves the **next** script or assistant shutdown in advance, so an unattended job can finish its work and then power the PC
off. Body for grant: `{"minutes": 120, "scope": "any"}`. `minutes` is clamped to 5 to 720 (default 120). `scope` is `any`, `api` (the REST token
only) or `mcp`. The grant is **single use**: the first matching `POST /api/shutdown` (or `shutdown_pc`) while it is active goes straight through
(`200 {"queued":true,"approvedBy":"standing approval"}`) and consumes it. It is never forced, the PC still refuses while anyone is logged in, the
60 s delay and cancel still apply, and it is not used up when the PC is already off. Expired or revoked grants are ignored. Bearer and MCP
tokens get `403`/`401`. Telegram: `/allowoff [api|mcp|any] [90m|2h]` and `/revokeoff`. `GET /api/status` shows an active grant as
`shutdown.grant` (`{scope, expiresInS}`).

### `POST /api/shutdown/approve` and `POST /api/shutdown/deny`  (cookie only)
Answer a pending request. **Human sessions only**: the Bearer token gets `403` and the MCP token gets `401`. On Telegram the same
answers are `/approve` and `/deny`, from an allowed user. Approving returns `{"ok":true,"queued":true}`; with nothing pending (or an
expired request) it returns `{"ok":false,"reason":"none"}`.

### `POST /api/shutdown/cancel`  (Bearer or cookie)
Same response shape as `/api/shutdown`. Cancels a scheduled power-off (the PC replies `cancelled`, or `none` if nothing was scheduled).

### `POST /api/admin/restart`  (Bearer only)
Restarts the Durable Object so freshly deployed code takes effect. State is kept. Returns `{"ok":true}`.

### `POST /mcp`  (MCP clients, Bearer `MCP_TOKEN`)
Stateless MCP server (JSON-RPC 2.0). Disabled (`404`) until `MCP_TOKEN` is set. `GET` is `405`; requests with an `Origin` header are `403` unless allow-listed; bad token `401` with `WWW-Authenticate: Bearer`. Details: [MCP.md](MCP.md).

### `POST /device/poll`  (ESP8266 only)
HMAC-signed, see [ARCHITECTURE.md](ARCHITECTURE.md#wire-protocols). Anything unsigned gets `403`, a malformed nonce `400`.

### `POST /telegram/webhook`  (Telegram only)
Requires header `X-Telegram-Bot-Api-Secret-Token: <TELEGRAM_WEBHOOK_SECRET>`, else `403`. Updates from users not in
`TELEGRAM_ALLOWED_IDS` are accepted (`200`) but ignored.

## Errors
`401 {"error":"unauthorized"}` · `415 content-type must be application/json` · `429` login locked · `404 {"error":"not found"}` · `500 {"error":"internal error"}`

## Telegram commands

| Command | Effect |
|---|---|
| `/wake` | Queue a wake. You get "Wake queued", then "The PC is online." (or a failure message after 3 min). |
| `/status` | PC online/offline, ESP8266 connected, shutdown state. |
| `/off` | Arms a shutdown. Reply `/confirm` within 60 s. `/off force` ignores logged-in users. |
| `/confirm` | Sends the armed shutdown. Replies: scheduled, or refused with the number of sessions. |
| `/allowoff [api|mcp|any] [2h]` / `/revokeoff` | Approve the next script or assistant shutdown in advance (once, 5 min to 12 h, default 2 h), or withdraw it. |
| `/approve` / `/deny` | Answer a shutdown that a script or assistant requested (it waits 10 minutes for you). |
| `/cancel` | Cancels a scheduled power-off. |
| anything else | Help text. |

## curl cheatsheet
```bash
H=https://wol-gateway.<subdomain>.workers.dev
A="Authorization: Bearer $API_TOKEN"
curl -s -H "$A" $H/api/status
curl -s -X POST -H "$A" -H 'content-type: application/json' -d '{}' $H/api/wake
curl -s -X POST -H "$A" -H 'content-type: application/json' -d '{}' $H/api/shutdown    # files a request (202); a human approves it
curl -s -X POST -H "$A" -H 'content-type: application/json' -d '{}' $H/api/shutdown/cancel
```

## The ESP8266's own LAN API (fallback)
Served by the firmware at `http://wol.local/` (or its IP). It uses a **different** token (`API_TOKEN` in `wol_esp8266/secrets.h`).

| Endpoint | Auth | Result |
|---|---|---|
| `GET /api/health` | none | `{"ok":true,"uptime_s":..,"rssi":..,"heap":..}` |
| `GET /api/status` | Bearer | `{"host":"<PC_NAME>","online":true,"last_wake_s_ago":-1}` (pings the PC) |
| `POST /api/wake` | Bearer | `{"sent":true}` (3 magic packets) |

Five wrong tokens lock the LAN API for 30 s. It cannot shut the PC down (that path goes through the Worker).
