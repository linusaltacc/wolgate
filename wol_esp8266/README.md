# wol_esp8266: ESP8266 firmware

Runs on a generic ESP8266 module (4 MB flash). It is the only always-on piece inside the home network.

## What it does
1. **Polls the Worker** (`POST /device/poll`, every 5 s, HMAC-signed) and sends back: is the PC online (ICMP ping, cached 10 s), RSSI, uptime,
   and the result of the last command.
2. **Wakes the PC** when the Worker answers `W:<id>`: 3 magic packets to the subnet broadcast address on UDP ports 9 and 7, once per id.
3. **Relays shutdown/cancel** (`S:<id>:<force>` / `C:<id>`) to espoff on the PC as a signed UDP packet (to `PC_IP`, and `PC_ALT_IP` if set),
   waits for the signed reply, and reports it to the Worker. Late `abort`/`failed` replies are forwarded too.
4. Serves a **LAN-only fallback** at `http://wol.local/` (mDNS) and `/api/*` with its own token (see [`../docs/API.md`](../docs/API.md)).

## Configuration: `secrets.h` (git-ignored; copy from `secrets.h.example` or run `scripts/gen-secrets.py`)

| Define | Meaning |
|---|---|
| `WIFI_SSID`, `WIFI_PASS` | 2.4 GHz network |
| `API_TOKEN` | token for the LAN fallback API only |
| `CF_HOST` | Worker host, e.g. `wol-gateway.<subdomain>.workers.dev` (empty = cloud relay disabled) |
| `DEVICE_SECRET` | must equal `DEVICE_SECRET` in the Worker's secrets |
| `PC_NAME`, `PC_MAC`, `PC_IP` | the PC: label, **wired** NIC MAC (`AA:BB:CC:DD:EE:FF`), IPv4 address (pinged for online/offline) |
| `PC_ALT_IP` | optional second PC address (e.g. its WiFi) that also receives shutdown packets; `""` to disable |
| `ESPOFF_SECRET`, `ESPOFF_PORT` | must equal `SECRET`, `PORT` in `espoff.conf` (never sent to Cloudflare) |

Optional TLS verification: create `cf_root.h` containing `#define CF_ROOT_PEM "-----BEGIN CERTIFICATE-----\n..."` with the root CA of your
Worker host. Off by default because every message is HMAC-signed with a per-request nonce (see ARCHITECTURE.md); a CA change would
otherwise silently stop the relay.

## Build and flash
```bash
arduino-cli compile --upload -p <serial-port> \
  --fqbn "esp8266:esp8266:generic:xtal=160,eesz=4M,baud=460800" wol_esp8266
```
Needs: ESP8266 core **3.1.2**, **ArduinoJson 7.1.0**, **ESP8266Ping 1.1.0** (GitHub, see SETUP step 5). Image ~450 KB; heap during a TLS poll ~15 KB.
There is no OTA; use USB. Close any serial monitor before uploading.

## Tunables (top of the sketch / constants)
| Constant | Default | Meaning |
|---|---|---|
| `CF_POLL_MS` | 5000 | poll interval (longer = fewer Cloudflare requests, slower wake pickup) |
| ping cache | 10 s | how often the PC is pinged |
| LAN API lockout | 5 failures → 30 s | `authorized()` |
| UDP exchange | 3 tries × 1.5 s | `espoffCommand()` |

## Serial log (115200)
```
Connected. IP ...  RSSI ...         WiFi up
Cloud relay enabled: <host>         CF_HOST set
[CF] wake request <id>              Worker asked for a wake  → [WOL] magic packet sent to <broadcast>
[CF] SHUT request <id>              shutdown command         → [ESPOFF] SHUT <id> -> scheduled:60 | busy:2 | noreply
[CF] poll failed: <code> ...        network or secret problem (see docs/TROUBLESHOOTING.md)
[CF] bad response signature, ignored   wrong DEVICE_SECRET or someone tampering
```
