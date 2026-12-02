# Architecture

## The problem

A PC at home must be switched on and off remotely, but:
- a powered-off PC can only be woken by a Wake-on-LAN (WoL) **broadcast packet on its own LAN**, which the internet cannot send;
- the home router must not expose anything to the internet;
- 

Solution: a tiny always-on device **inside** the LAN (the ESP8266) that only makes *outbound* connections, plus a public mailbox with authentication
(a Cloudflare Worker) both sides talk to.

## Components

```
┌─────────────┐   HTTPS (Bearer token)         ┌───────────────────────────────┐
│ VPS / script│ ─────────────────────────────► │  Cloudflare Worker "wol-gateway"│
└─────────────┘                                │   router + auth + Telegram     │
┌─────────────┐   HTTPS (password → cookie)    │   └─ Durable Object "WolState"  │
│ Browser     │ ─────────────────────────────► │      (queue, heartbeat, log)    │
└─────────────┘                                └───────────────▲────────────────┘
┌─────────────┐   webhook (secret header)                      │ HTTPS poll every 5 s
│ Telegram    │ ──────────────────────────────► (same Worker)  │ (HMAC-signed, nonce-bound)
└─────────────┘                                                │
                      home LAN                          ┌──────┴───────┐
        ┌─────────────────────────────────────────────  │   ESP8266    │
        │                                               │ wol_esp8266  │
        │  UDP broadcast :9/:7  (magic packet)          └──┬────────┬──┘
        ▼                                                  │        │ signed UDP :40010
 ┌─────────────┐   ◄───────────────────────────────────────┘        ▼
 │ the PC (off)  │                                            ┌───────────────┐
 │ NIC listens │                                            │ the PC: espoff  │ → systemctl poweroff
 └─────────────┘                                            └───────────────┘
```

| Component | Runs on | Responsibility | State |
|---|---|---|---|
| **wol_esp8266** | ESP8266EX, 160 MHz, ~15 KB heap free during TLS | Poll the Worker; send magic packets; ping the PC (ICMP) to report online/offline; relay shutdown/cancel to espoff; LAN fallback UI | RAM only |
| **wol-gateway** | Cloudflare Worker | Auth (bearer, password cookie, Telegram secret, device HMAC); API; Telegram bot; web UI | none |
| **WolState** | Durable Object (SQLite-backed, one instance) | Pending wake/command, ESP heartbeat, the PC online flag, event log, Telegram notifications, login lockout | Durable Object storage |
| **espoff** | The PC, systemd service as unprivileged user | Verify signed UDP command; refuse when users are logged in; delay; power off via polkit | in-memory timer |

## Flow 1: wake

1. Caller asks for a wake (web button / `/wake` / `POST /api/wake`). The Worker authenticates it and calls
   `WolState.requestWake`. If the relay is alive **and** the PC is already online it answers "online" and does nothing;
   if a wake is already pending it answers "pending". Otherwise it stores `pending = {id, source}` (valid for 5 min).
2. Within 5 s the ESP8266's next poll gets `W:<id>` back (signed). It sends **3 magic packets** to the subnet broadcast address
   on UDP ports 9 and 7 (`102 bytes: 6 × FF + 16 × MAC`), remembers the id so it never fires twice, and acknowledges the id
   (`ack=<id>`) on its next poll (sent 0.5 s later).
3. The Worker clears `pending`, logs "wake delivered". The PC's NIC (WoL armed) powers the PC on.
4. The ESP8266 pings the PC (cached 10 s). When it answers, the next heartbeat reports `online=1`; the Worker logs "the PC came
   online" and, if the request came from Telegram, messages "the PC is online". If nothing comes within **3 min**, a Durable Object
   *alarm* messages "did not come online" (or "ESP8266 is not checking in").

## Flow 2: shutdown

1. Caller requests a shutdown. A **human** (web click, or Telegram `/off` + `/confirm`) goes straight to step 2. A **script or assistant**
   (REST token, MCP) only files an *approval request* in the Durable Object and the allowed Telegram users are messaged; nothing is sent
   until a human answers `/approve` or presses Approve on the web page (the REST and MCP tokens cannot approve), and an unanswered request
   expires after 10 minutes. If a human has left a one-time **standing approval** (`/allowoff`, or the web button) that matches the caller, the request
   uses it up and goes straight through instead. The Worker refuses if the relay is offline or the PC is already off. A single command may be in flight at a time. It stores `cmd = {id, type: off|cancel, force, source}`
   (valid 60 s). **`force` is honoured only from the web session / Telegram, never from the bearer-token API.**
2. The next poll returns `S:<id>:<force>` (or `C:<id>`). The ESP8266 sends one signed UDP packet to the PC (both its wired and
   WiFi addresses), retrying up to 3 × 1.5 s, and waits for the signed reply.
3. **espoff** verifies source IP, timestamp window, HMAC and that the id is new, then:
   - without `force`: counts login sessions (`loginctl`, `Class=user`, state active/online). If any → replies `busy:<n>`.
   - otherwise schedules `systemctl poweroff` in `DELAY` (60 s) and replies `scheduled:60`.
4. The ESP8266 reports the result on its next poll (`sack=<id>&sres=scheduled:60`). The Worker updates the shutdown state and tells
   the Telegram user ("the PC will power off in 60s. Send /cancel to abort." / "Refused: 2 login session(s) active...").
5. When the 60 s elapse espoff checks sessions **again** (unless forced). If someone logged in meanwhile it aborts and sends an
   asynchronous `abort:<n>` which the ESP8266 forwards. Otherwise it powers off, the ESP8266's ping starts failing, and the
   Worker messages "the PC is off".
6. **Cancel** works the same way (`CANC` packet) and replies `cancelled` or `none`.

## Wire protocols

### ESP8266 ↔ Worker: `POST /device/poll`

- Request headers: `X-Nonce` = 16 random hex chars (from the ESP8266 hardware RNG), `X-Sig` = `HMAC-SHA256(DEVICE_SECRET, "poll|" + nonce + "|" + body)` hex.
- Body (`application/x-www-form-urlencoded`, ≤ 512 bytes): `online=0|1 & rssi=<dBm> & up=<s> & ack=<wake id> [& sack=<cmd id> & sres=<result>]`.
- Response body: `N` (nothing) or a comma-separated list of `W:<id>`, `S:<id>:<0|1>`, `C:<id>`.
- Response header `X-Sig` = `HMAC-SHA256(DEVICE_SECRET, "resp|" + nonce + "|" + body)`. The ESP8266 **ignores any reply whose signature does not
  match its own nonce**, so a forged or replayed answer can never trigger a wake or shutdown.
- `sres` values: `scheduled:<s>`, `busy:<n>`, `abort:<n>`, `cancelled`, `none`, `failed:poweroff`, `noreply`, `timesync`.

### ESP8266 ↔ espoff: UDP, port 40010

```
→  v1|SHUT|<id 8 hex>|<force 0/1>|<unix ts>|<hmac>      schedule power-off
→  v1|CANC|<id>|0|<unix ts>|<hmac>                      cancel
←  v1|R|<id>|<kind>|<detail>|<unix ts>|<hmac>           kind: scheduled busy cancelled none abort failed
```
`hmac` = `HMAC-SHA256(ESPOFF_SECRET, everything before the last "|")`, hex. espoff drops (silently) anything from a source IP not in
`ALLOW_FROM`, with a timestamp more than `SKEW` (30 s) off, with a bad signature, or malformed. A repeated id is answered from a
cache and **never acted on twice** (covers retries, the two destination addresses, and replays). The ESP8266 needs NTP time
(`configTime`), otherwise it reports `timesync` and refuses to send.

### Telegram

Telegram posts updates to `/telegram/webhook` with the header `X-Telegram-Bot-Api-Secret-Token` (set when the webhook is
registered). The Worker checks it, then checks the sender's id against `TELEGRAM_ALLOWED_IDS`; anyone else is ignored without a reply.
`/off` only *arms* a 60-second confirmation held in the Durable Object; `/confirm` from the same chat sends the command.

## Durable Object state (single instance, `DO_NAME`)

```
pending        {id, ts, source}            wake waiting for the ESP8266 to pick up (TTL 5 min)
approval       {source, ts}                shutdown requested by a script/assistant, waiting for a human (TTL 10 min)
grant          {scope, expiresAt, by}      a human's one-time advance approval of the next script/assistant shutdown (5 min to 12 h)
cmd / lastCmd  {id, type, force, ts, source, chat}   shutdown/cancel in flight (TTL 60 s) / last acknowledged
esp            {lastSeen, rssi, up}        alive when seen within 30 s
The PC           {online, since}             last heartbeat's ping result
shutdown       {state: none|scheduled|refused|cancelled|done|failed, ts}
notify / notifyOff / confirm   Telegram follow-ups and the pending /confirm
log            last 30 events              login {fails, lockUntil}   5 wrong passwords → 5 min lockout
```

## Security model

| Threat | Mitigation |
|---|---|
| Someone on the internet hits the web page or API | Password (web) and bearer token (API); 5 wrong passwords lock the login for 5 minutes; the session cookie is `HttpOnly; Secure; SameSite=Strict`; cookie-authenticated POSTs must be `application/json`, which blocks cross-site form posts; strict CSP; secrets are compared in constant time and never logged. |
| Forged Worker replies telling the ESP8266 to wake or shut down | Every reply is an HMAC over the ESP8266's per-request random nonce, and the ESP8266 ignores any reply that does not verify. TLS certificate checking on the ESP8266 is **off by default** because the signatures already guarantee authenticity (a man in the middle can drop traffic, not forge it). Optional: put the root CA in `wol_esp8266/cf_root.h`. |
| Someone on your WiFi sends UDP to espoff | Source-IP allow-list, HMAC with a secret that **never leaves the ESP8266 and the PC** (Cloudflare never sees it), a 30 s timestamp window, and one-time ids. An attacker who can both sniff and spoof the ESP8266's address could replay a captured packet within 30 s; that is accepted for a home LAN. |
| Leaked `API_TOKEN` (for example from a compromised VPS) | It can request a wake and **file a shutdown request**, which does nothing until a human approves it (the token cannot approve). It cannot force, change settings or read secrets. Rotate it by regenerating and running `push-secrets.sh`. |
| An AI assistant connected over MCP is tricked into acting | `/mcp` has its own token, off until configured. `shutdown_pc` is disabled unless listed in `MCP_TOOLS`, can never be forced, and is marked destructive so clients can ask for confirmation. Tool output contains only fixed strings. See [MCP.md](MCP.md). |
| Compromised Cloudflare account | Can queue wake and shutdown commands (the ESP8266 will relay them) but cannot reach the PC directly, and `ESPOFF_SECRET` is not stored there. |
| Code execution on the PC through espoff | The service runs as an unprivileged user with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp` and address families limited to IPv4 and UNIX sockets. Its only privilege is a polkit rule for `org.freedesktop.login1.power-off`. It never executes anything taken from a packet. |
| Accidental shutdown | The login-session guard (checked at request time and again after the delay), a 60 s delay, cancel, a two-step confirm in Telegram, a confirm dialog on the web, and `force` only for humans. |
| The session check fails | Treated as busy, so the shutdown is refused. |

Not covered: physical access, a compromised ESP8266 flash (its secrets are stored there), and sessions being the only definition of
"busy" (see Limitations). Also, the web-login lockout is global, so someone guessing wrong passwords can lock you out for 5 minutes;
a per-address lockout would fix that.

## Design decisions (and what was rejected)

- **ESP8266 polls the Worker** instead of being called: it is behind NAT/CGNAT and must not accept inbound connections. 5 s polling
  is irrelevant next to a ~40 s boot. Holding a connection open (long poll / WebSocket) would keep the Durable Object running
  continuously and consume most of the free duration quota.
- **Shutdown via the ESP8266 relay over the LAN** (not an agent on the PC polling Cloudflare): the PC needs no internet-facing
  channel and no polling, and the shared secret stays off Cloudflare. Trade-off: the PC depends on the ESP8266's IP and the LAN.
- **Online status = ICMP ping**, not TCP: the PC's firewall blocks TCP from the LAN (SSH only via Tailscale) but allows ping.
- **polkit instead of sudo** for power-off: lets the service run with `NoNewPrivileges`, and grants exactly one action.
- **One Durable Object, named by `DO_NAME`**: all state is tiny and serialised, which removes races between the ESP8266, the web and
  Telegram. Because the ESP8266 keeps it busy, new code is applied with `POST /api/admin/restart`.
- **No OTA** on the ESP8266: keeps the image small (RAM is the constraint with TLS); flash over USB.
- **Pinned wrangler 4.70.0**: newer releases require Node >= 22.12.

## Limitations

- "Busy" means *a login session exists*. A detached job (cron, systemd service, `nohup`) with no session will not stop a shutdown.
  If you need that, extend `Agent.sessions()` in `espoff/espoff.py` (e.g. check a lock file or `systemd-inhibit` locks).
  Stale or forgotten SSH sessions also count as busy, by design.
- ESP8266 IP changes break shutdown (not wake) until `ALLOW_FROM` is updated: use a DHCP reservation.
- WoL needs wired Ethernet on the PC, BIOS support, and the NIC armed at shutdown.
- Cloudflare free-tier request quotas apply (about 2 requests per poll: ~35k/day for the ESP8266 alone at 5 s). Check current limits.
- The real power-off after the delay is covered by tests and a dry run; run the full cycle once on your hardware (SETUP step 7).
