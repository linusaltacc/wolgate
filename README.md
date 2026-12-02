# wolgate

Wake and shut down a home PC from a web page, Telegram, or an API. Nothing on your network accepts inbound
connections: a small ESP8266 on the LAN makes outbound requests only.

```
 Browser ──┐
 Telegram ─┼──► Cloudflare Worker  ◄── HTTPS poll every 5 s ── ESP8266 (home LAN) ──► magic packet ──► the PC boots
 VPS/API ──┘    (wol-gateway)                                       │
                                                                     └─ signed UDP ──► espoff on the PC ─► power off
```

| Part | Folder | What it is |
|---|---|---|
| **wol_esp8266** | [`wol_esp8266/`](wol_esp8266/) | Firmware for the ESP8266. Sends the Wake-on-LAN packet, polls the Worker, relays shutdown commands to the PC. Also serves a LAN-only fallback page at `http://wol.local/`. |
| **wol-gateway** | [`cf_worker/`](cf_worker/) | Cloudflare Worker + Durable Object. Public web UI (password), Telegram webhook, bearer-token API, and the wake/shutdown queue. |
| **espoff** | [`espoff/`](espoff/) | Small Python service on the PC ("ESP says off"). Accepts the ESP8266's signed shutdown command, waits 60 s, re-checks for logged-in users, then powers off. |

Also in the repo: [`pc/`](pc/) (systemd unit that keeps Wake-on-LAN armed), [`examples/`](examples/) (a VPS job wrapper),
[`scripts/`](scripts/) (secret generator), [`docs/`](docs/).

## What you can do

| Action | Web UI | Telegram | API (Bearer token) |
|---|---|---|---|
| Wake | **Wake PC** | `/wake` | `POST /api/wake` |
| Power off (60 s delay) | **Shut down PC** | `/off` then `/confirm` | `POST /api/shutdown` only **requests** it; a human must approve |
| Power off even if someone is logged in | not offered | `/off force` then `/confirm` | not allowed |
| Approve or deny a shutdown requested by a script or assistant | **Approve** / **Deny** buttons | `/approve`, `/deny` | not allowed (humans only) |
| Pre-approve the next script shutdown (once, time-limited) | **Pre-approve** button | `/allowoff 2h`, `/revokeoff` | not allowed (humans only) |
| Cancel a scheduled power-off | **Cancel shutdown** | `/cancel` | `POST /api/shutdown/cancel` |
| Status | page | `/status` | `GET /api/status` |
| Same controls for AI assistants and agents | n/a | n/a | MCP server at `POST /mcp` ([`docs/MCP.md`](docs/MCP.md)) |

Telegram also messages you when the PC is up, when it is off, and when a shutdown is refused or aborted.

**Safety rules built in**
- **A script or an AI assistant can only request a shutdown.** Nothing is powered off until a human approves it on Telegram
  (`/approve`) or the web page, and unanswered requests expire after 10 minutes. You can also pre-approve the next one
  (`/allowoff 2h`): a script that finishes its work can then power the PC off by itself, once. Wakes need no approval.
- A power-off is **refused if anyone is logged in** (desktop or SSH), and checked **again** when the 60 s are up. Only a
  human on the web UI/Telegram can `force` it; scripts and the API never can, and an approved request is never forced.
- Nothing is exposed inbound: the ESP8266 and the Worker talk over outbound HTTPS, and the ESP8266 talks to the PC on the LAN
  with signed, replay-protected UDP.
- The Worker, the ESP8266 and the PC authenticate each other with separate HMAC secrets. See
  [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Quick start

Full walk-through: **[`docs/SETUP.md`](docs/SETUP.md)**. In short:

```bash
python3 scripts/gen-secrets.py          # 1. matching secrets for all three parts (edit WiFi in wol_esp8266/secrets.h)
cd cf_worker && npm ci                  # 2. deploy the Worker
npx wrangler login && npx wrangler deploy && scripts/push-secrets.sh
#   put the printed *.workers.dev host into CF_HOST in wol_esp8266/secrets.h
arduino-cli compile --upload -p <serial-port> \
  --fqbn esp8266:esp8266:generic:xtal=160,eesz=4M,baud=460800 wol_esp8266   # 3. flash the ESP8266
scp -r espoff <pc>: && ssh -t <pc> 'sudo bash ~/espoff/install.sh'          # 4. install espoff on the PC
```

The PC itself also needs Wake-on-LAN enabled (BIOS and a systemd unit): [`docs/SETUP.md`](docs/SETUP.md) step 1.

## Documentation

| Doc | Contents |
|---|---|
| [`docs/SETUP.md`](docs/SETUP.md) | Step-by-step install from zero, verification checklist, VPS integration, uninstall |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | Components, data flows, wire protocols, state machine, security model, design decisions |
| [`docs/API.md`](docs/API.md) | Every HTTP endpoint, Telegram commands, status JSON |
| [`docs/MCP.md`](docs/MCP.md) | MCP server: tools, setup, security, roadmap (OAuth, running jobs on the PC) |
| [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md) | Symptoms, causes and fixes (including the ones this build actually hit) |
| Per-part READMEs | [`wol_esp8266/`](wol_esp8266/README.md), [`cf_worker/`](cf_worker/README.md), [`espoff/`](espoff/README.md) |

## Tests

```bash
cd cf_worker && npm test                # Worker + Durable Object logic under plain Node (no Cloudflare needed)
python3 espoff/test_espoff.py           # espoff in dry-run mode (nothing is ever powered off)
```

## Values you set (all in git-ignored files)

| What | Where | Example |
|---|---|---|
| PC name, **wired** NIC MAC, PC IP | `wol_esp8266/secrets.h` (`PC_NAME`, `PC_MAC`, `PC_IP`) | `my-pc`, `AA:BB:CC:DD:EE:FF`, `192.168.x.x` |
| Optional second PC address (e.g. its WiFi) | `wol_esp8266/secrets.h` (`PC_ALT_IP`) | `192.168.x.x` |
| Worker host | `wol_esp8266/secrets.h` (`CF_HOST`) | `wol-gateway.<subdomain>.workers.dev` |
| ESP8266 address allowed to send shutdown packets | `espoff/espoff.conf` (`ALLOW_FROM`) | `192.168.x.x` (give the ESP8266 a DHCP reservation) |

## Secrets

Real secrets and device values are **never** committed: `cf_worker/secrets.json`, `wol_esp8266/secrets.h` and `espoff/espoff.conf` are in
`.gitignore`. Each has a `.example` file. `scripts/gen-secrets.py` creates all three with the shared values consistent.
If a secret leaks, regenerate with `--force`, then redeploy the Worker secrets, reflash the ESP8266 and reinstall espoff.

## Status of this build

| Verified on real hardware | Result |
|---|---|
| Wake from the web UI and from Telegram | PC fully off, booted in about 31 s |
| Full cycle with the final firmware: **forced** shutdown from the web session, then wake via the API | accepted in about 5 s, powered off 60 s later (about 72 s after the request), wake delivered within 5 s, PC answering ping about 30 s after the wake |
| Shutdown **refused** while a user is logged in (full path: Worker, ESP8266, UDP, espoff, and back) | yes |
| espoff and the WoL unit come back by themselves after the power-cycle | yes |

| Covered by automated tests / dry run only | |
|---|---|
| Cancel during the delay, and abort when a login appears during it | `espoff/test_espoff.py` (dry run), `cf_worker/test/` |
| Telegram `/off` + `/confirm` + `/cancel` from a phone | Worker tests (simulated updates) |
| A **non-forced** shutdown of an idle PC (no sessions) | not yet run: the forced run exercised the same delay and power-off path |

Run the non-forced cycle once with the PC idle and no SSH/desktop sessions open: [`docs/SETUP.md`](docs/SETUP.md), step 7.
