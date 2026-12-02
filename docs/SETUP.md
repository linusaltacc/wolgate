# Setup, from zero

Follow the steps in order. Every command that needs `sudo` or a password is something **you** type; nothing here needs
your secrets pasted anywhere except the local files named below.

## 0. What you need

| Item | Notes |
|---|---|
| The PC to control ("the PC") | Wired Ethernet, Linux with systemd + polkit (tested on Ubuntu). Wake-on-LAN works over **wired** Ethernet only. |
| An ESP8266 board | Tested: generic ESP8266EX module with **4 MB** flash. The build is ~450 KB, so **512 KB chips will not fit**. |
| USB **data** cable | Charge-only cables look fine but never show a serial device. |
| Mac, Linux or Windows computer | To compile and flash. Tested on macOS with Arduino IDE's bundled `arduino-cli` 0.29. |
| Arduino toolchain | ESP8266 core **3.1.2**; libraries **ArduinoJson 7.1.0** (Library Manager) and **ESP8266Ping 1.1.0** (**not** in the Library Manager index: install from <https://github.com/dancol90/ESP8266Ping>). |
| Node.js | **>= 20** for the pinned `wrangler 4.70.0`. (Newer wrangler needs Node >= 22.12; `npm ci` keeps the pinned one.) |
| Cloudflare account | Free plan is enough (Workers + SQLite-backed Durable Objects). |
| Telegram (optional) | A bot from @BotFather, and your numeric id from @userinfobot. |
| 2.4 GHz WiFi | The ESP8266 has no 5 GHz radio. |

Examples use placeholder values (`enp5s0`, `192.168.x.x`, and `<pc>` = your PC's SSH host: a Tailscale name or `user@host`).
Substitute your own; see "Values you set" in the [README](../README.md).

---

## 1. Prepare the PC for Wake-on-LAN

1. **BIOS/UEFI:** enable *Wake on LAN* (menu names vary by vendor, e.g. *Settings > Platform Power*) and make sure *ErP/EuP/Deep Sleep* is **off**.
   Some boards have no separate "PME wake" option; that is fine.
2. **Find the wired interface and its MAC:**
   ```bash
   ip -br link        # e.g. enp5s0  UP  AA:BB:CC:DD:EE:FF
   ```
3. **Keep WoL armed.** By default Linux leaves the NIC at `Wake-on: d` (disabled) after every boot, so the PC will not wake
   from power-off. Install the template unit [`pc/wol@.service`](../pc/wol@.service); the text after `@` is the interface name:
   ```bash
   sudo cp pc/wol@.service /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now wol@enp5s0.service
   sudo ethtool enp5s0 | grep Wake-on      # must say: Wake-on: g
   ```
   The unit re-applies the setting **at shutdown too** (`ExecStop`), because NetworkManager can reset it on the way down.
   > The port LED is **not** a reliable indicator: on the test PC, the lights were dark while powered off and WoL still worked.
4. **If the PC uses a Tailscale exit node,** allow LAN access, otherwise its replies to LAN devices go into the tunnel and the
   ESP8266 can never see it as "online":
   ```bash
   sudo tailscale set --exit-node-allow-lan-access=true
   ```
5. **Optional: a DHCP reservation** for the PC's wired NIC in your router (the firmware pings `TARGET_IP`).

## 2. Generate secrets

From the repo root:

```bash
python3 scripts/gen-secrets.py
```

This creates three git-ignored files with consistent, random values (mode 600) and prints no secrets:

| File | Holds |
|---|---|
| `cf_worker/secrets.json` | Worker secrets: `API_TOKEN` (for your VPS), `WEB_PASSWORD`, `SESSION_SECRET`, `DEVICE_SECRET`, `TELEGRAM_*` |
| `wol_esp8266/secrets.h` | WiFi, a LAN-only `API_TOKEN`, `CF_HOST`, `DEVICE_SECRET` (same as Worker), `ESPOFF_SECRET` |
| `espoff/espoff.conf` | `SECRET` (same as `ESPOFF_SECRET`), port, allowed source IP, delay |

Now edit **`wol_esp8266/secrets.h`**: set `WIFI_SSID` and `WIFI_PASS`. Leave `CF_HOST` for step 3.
Your web password is `WEB_PASSWORD` in `cf_worker/secrets.json` (change it if you like).

> Two different `API_TOKEN`s exist on purpose: the Worker's (internet-facing, for your VPS) and the firmware's (LAN fallback only).

## 3. Deploy the Worker (Cloudflare)

```bash
cd cf_worker
npm ci                              # installs the pinned wrangler (package-lock.json)
npx wrangler login                  # opens a browser; you click Allow (do this within ~3 minutes)
npx wrangler deploy                 # prints https://wol-gateway.<your-subdomain>.workers.dev
scripts/push-secrets.sh             # uploads cf_worker/secrets.json (empty values are skipped)
```

- If your account has no `workers.dev` subdomain yet, wrangler asks you to pick one.
- Put the host (no `https://`) into `CF_HOST` in `wol_esp8266/secrets.h`, e.g. `wol-gateway.yourname.workers.dev`.
- Smoke test (use your `API_TOKEN` from `secrets.json`):
  ```bash
  curl -s -H "Authorization: Bearer $API_TOKEN" https://<host>/api/status
  # {"esp":{"alive":false,...},"the PC":{"online":null,...},...}   <- relay not connected yet, that is expected
  ```
- Open `https://<host>/` in a browser and sign in with `WEB_PASSWORD`.

## 4. Telegram (optional)

1. In Telegram, talk to **@BotFather** > `/newbot` and copy the token.
2. Talk to **@userinfobot** to get your numeric user id.
3. Put them in `cf_worker/secrets.json` as `TELEGRAM_BOT_TOKEN` and `TELEGRAM_ALLOWED_IDS` (comma-separate several ids).
4. ```bash
   cd cf_worker
   scripts/push-secrets.sh
   scripts/set-telegram-webhook.sh https://<host>
   ```
   Expect `{"ok":true,"result":true,"description":"Webhook was set"}`.
5. Send `/status` to your bot. Anyone not in `TELEGRAM_ALLOWED_IDS` is silently ignored.

## 5. Build and flash the ESP8266

1. In `wol_esp8266/wol_esp8266.ino` check the constants at the top:
   `TARGET_MAC` (the PC's wired MAC), `TARGET_IP` (its wired IP, used for the online check), `TARGET_NAME`, `HOSTNAME`.
2. Install the toolchain once:
   ```bash
   arduino-cli config add board_manager.additional_urls https://arduino.esp8266.com/stable/package_esp8266com_index.json
   arduino-cli core update-index && arduino-cli core install esp8266:esp8266@3.1.2
   arduino-cli lib install "ArduinoJson@7.1.0"
   arduino-cli config set library.enable_unsafe_install true
   arduino-cli lib install --git-url https://github.com/dancol90/ESP8266Ping
   ```
   (Arduino IDE users: install the core and ArduinoJson through Boards/Library Manager, and ESP8266Ping by downloading the ZIP from
   GitHub and using *Sketch > Include Library > Add .ZIP Library*.)
3. Plug the board in and find the port (`ls /dev/cu.*` on macOS; `ls /dev/ttyUSB*` on Linux).
4. Build and upload:
   ```bash
   arduino-cli compile --upload -p /dev/cu.usbserial-0001 \
     --fqbn "esp8266:esp8266:generic:xtal=160,eesz=4M,baud=460800" wol_esp8266
   ```
   Close any serial monitor first; it holds the port.
5. Watch the boot (115200 baud; a burst of garbage first is the ROM at 74880 baud, normal):
   ```
   Connecting to <ssid>....... Connected. IP 192.168.x.x ...
   Cloud relay enabled: <host>
   Ready: http://wol.local/
   ```
6. **Give the ESP8266 a DHCP reservation** in your router. espoff only accepts packets from its IP, so if the IP changes,
   shutdown stops working (wake keeps working).
7. After ~10 s `/api/status` should show `"esp":{"alive":true...}` and `"the PC":{"online":true|false}`.

## 6. Install espoff on the PC

espoff is the piece that actually powers the PC off. Skip this step if you only want wake.

```bash
scp -r espoff <pc>:                                  # copies the folder (incl. your espoff.conf secret) to ~/espoff
ssh -t <pc> 'sudo bash ~/espoff/install.sh'          # you type the PC's sudo password
```

The installer creates a locked-down `espoff` user, installs `/opt/espoff/espoff.py` and `/etc/espoff.conf` (root:espoff 0640),
adds a polkit rule that lets that user **power off only**, installs and starts `espoff.service`
(`NoNewPrivileges`, `ProtectSystem=strict`, ...), adds a **ufw rule allowing UDP 40010 only from the ESP8266** if ufw is active,
and runs a self-test that does **not** power anything off. You should end with:

```
polkit:     espoff may power off  OK
loginctl:   session check works  OK
All good.
```

If you do not use ufw, allow `udp/40010` from the ESP8266's IP in whatever firewall you run. Afterwards you can delete
`~/espoff` on the PC (keep `uninstall.sh` if you want it). Logs: `journalctl -u espoff -f`.

## 7. Verify (checklist)

| # | Test | Expect |
|---|---|---|
| 1 | `curl http://wol.local/api/health` (LAN) | `{"ok":true,...,"heap":...}` |
| 2 | `GET /api/status` on the Worker | `esp.alive: true` within ~10 s |
| 3 | **Wake:** shut the PC down by hand, press **Wake PC** (or `/wake`) | ESP8266 logs `wake request`, the PC boots in ~40 s, Telegram says "the PC is online" |
| 4 | **Refusal:** keep an SSH session open to the PC, request shutdown from the web page (or `/off`, `/confirm`) | Worker log: "the PC refused shutdown: N login session(s) active". The PC stays up. |
| 5 | **Full cycle**, with **no** SSH/desktop sessions on the PC: shut down from the web page, or `POST /api/shutdown` then `/approve` | ~60 s later the PC powers off; Telegram "the PC is off" |
| 6 | **Cancel:** request shutdown, then `/cancel` within 60 s | "Shutdown cancelled", the PC stays up |
| 7 | Telegram `/off`, then `/confirm` within 60 s | as test 5 |

Test 5 is the one that actually powers the PC off, so run it when nothing important is running.
Items 1-4 were verified on the original hardware, and item 5 was run **forced** (same delay and power-off path) followed by a wake. Item 6 (cancel) and 7 (Telegram `/off`) are covered by automated tests only; see README, "Status of this build".

## 8. Using it from a VPS / server

Give the server the Worker's `API_TOKEN` and URL. [`examples/vps-run-on-pc.sh`](../examples/vps-run-on-pc.sh) shows the pattern:

```bash
WOL_URL=https://<host> WOL_API_TOKEN=... PC_SSH=user@<pc> ./vps-run-on-pc.sh 'cd ~/job && ./run.sh'
```

It wakes the PC if needed, waits for it, runs the command over SSH (Tailscale), then **requests** a shutdown if **it** woke the PC.
A script can only request: the PC powers off after a human approves on Telegram (`/approve`) or the web page, and the request
expires after 10 minutes. So an unattended server cannot switch the PC off by itself, **unless you pre-approve it**: before starting a
long job, send `/allowoff 6h` (or press *Pre-approve* on the web page). The first shutdown request in that window goes through once,
then the approval is used up. Use `/allowoff api 6h` to limit it to the REST token, and `/revokeoff` to withdraw it. Because espoff also refuses while any login
exists, a parallel job keeps the PC up; the script's own SSH session must be closed before the request (the example sleeps 5 s).
The API can **never** force a shutdown. Keep the token secret. It can wake the PC and request a power-off, which the PC still refuses while anyone is logged in.

## 8b. MCP clients (optional)

To let an MCP client (an assistant app or agent) check status and wake the PC, set `MCP_TOKEN` in `cf_worker/secrets.json`, deploy,
and run `scripts/push-secrets.sh`. The endpoint is `https://<host>/mcp` with `Authorization: Bearer <MCP_TOKEN>`. Shutdown is not
exposed unless you add `shutdown` to `MCP_TOOLS`. See [`MCP.md`](MCP.md).

## 9. Updating

| Change | How |
|---|---|
| Worker code | `cd cf_worker && npm test && npx wrangler deploy`, then restart the Durable Object (below) |
| Worker secrets | edit `cf_worker/secrets.json`, `scripts/push-secrets.sh` |
| Firmware | edit, `arduino-cli compile --upload ...` (USB needed; there is no OTA) |
| espoff | edit, `scp -r espoff <pc>:` and `sudo bash ~/espoff/install.sh` again (idempotent) |

**Restart the Durable Object after changing Worker/DO code.** The ESP8266 polls constantly, so the object never idles and keeps
running the *old* code after a deploy:
```bash
curl -X POST -H "Authorization: Bearer $API_TOKEN" https://<host>/api/admin/restart
```
(State survives; it is stored in Durable Object storage.) As a fallback, bump `DO_NAME` in `cf_worker/src/index.js`.

## 10. Uninstall

```bash
ssh -t <pc> 'sudo bash ~/espoff/uninstall.sh'                       # espoff, polkit rule, user, config
ssh -t <pc> 'sudo systemctl disable --now wol@enp5s0.service && sudo rm /etc/systemd/system/wol@.service'
sudo ufw status numbered   # delete the rule commented 'espoff from ESP8266'
cd cf_worker && npx wrangler delete                                 # removes the Worker and its Durable Object data
```
Revoke wrangler's access in your Cloudflare profile (authorized apps) if you no longer use it, and delete the Telegram bot in @BotFather.
