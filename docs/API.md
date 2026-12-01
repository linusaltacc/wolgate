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
```
200 {"queued": true,  "id": "..."}
200 {"queued": false, "reason": "esp_offline" | "off" | "pending"}
```
`queued:true` only means the command is on its way. The outcome arrives within a few seconds in `/api/status`
(`shutdown.state` = `scheduled` or `refused`) and, for Telegram requests, as a message.
The PC powers off after the delay (default 60 s) unless cancelled or a login appears.

### `POST /api/shutdown/cancel`  (Bearer or cookie)
Same response shape as `/api/shutdown`. Cancels a scheduled power-off (the PC replies `cancelled`, or `none` if nothing was scheduled).

### `POST /api/admin/restart`  (Bearer only)
Restarts the Durable Object so freshly deployed code takes effect. State is kept. Returns `{"ok":true}`.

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
| `/cancel` | Cancels a scheduled power-off. |
| anything else | Help text. |

## curl cheatsheet
```bash
H=https://wol-gateway.<subdomain>.workers.dev
A="Authorization: Bearer $API_TOKEN"
curl -s -H "$A" $H/api/status
curl -s -X POST -H "$A" -H 'content-type: application/json' -d '{}' $H/api/wake
curl -s -X POST -H "$A" -H 'content-type: application/json' -d '{}' $H/api/shutdown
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
