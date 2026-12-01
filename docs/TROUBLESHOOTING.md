# Troubleshooting

Start with the three status views; they split almost every problem into "ESP8266", "Worker" or "PC":

```bash
curl -s http://wol.local/api/health                                        # ESP8266 alive on the LAN? (no token)
curl -s -H "Authorization: Bearer $API_TOKEN" https://<host>/api/status     # what the Worker sees (esp.alive, pc.online, log)
ssh <pc> 'journalctl -u espoff -n 20 --no-pager'                            # what espoff did with the last command
```
The ESP8266's serial log (115200 baud) shows `[CF] ...` lines for cloud polls, `[WOL] ...` for magic packets, `[ESPOFF] ...` for PC commands.

---

## Wake

### The Worker says `esp.alive: false`
| Cause | Check / fix |
|---|---|
| ESP8266 off, or not on WiFi | `curl http://wol.local/api/health`. No answer: check power and `WIFI_SSID`/`WIFI_PASS` (2.4 GHz only). |
| `CF_HOST` empty or wrong in `secrets.h` | Serial log says `Cloud relay disabled` or polls fail. Host only, no `https://`, no path. |
| `DEVICE_SECRET` differs between `secrets.h` and the Worker | Serial: `[CF] poll failed: 403`/HTTP 403. Make both identical (re-run `scripts/gen-secrets.py --force`, push secrets, reflash). |
| Worker secrets never uploaded | Run `cf_worker/scripts/push-secrets.sh` after `wrangler deploy`. |
| ESP8266 is up but rebooting | `uptime_s` in `/api/health` keeps resetting: a bad USB cable or weak supply (brown-out during WiFi bursts). Use a good cable or power supply. |

### "Wake sent" but the PC does not power on
Test in this order:
1. **Does the NIC accept wake?** On the PC: `sudo ethtool <iface> | grep Wake-on` must say `g`. If it says `d`, the setting was lost
   at boot/shutdown. Install `pc/wol@.service` (SETUP step 1); it re-arms at boot and at shutdown.
2. **BIOS/UEFI:** *Wake on LAN* / *Power on by PCI-E* enabled; *ErP/EuP/Deep Sleep* disabled.
3. **Wired only.** WoL does not work over WiFi.
4. **Split sender from receiver:** send the same magic packet from another computer on the LAN
   ```bash
   python3 -c 'import socket as k;m=bytes.fromhex("AABBCCDDEEFF");s=k.socket(k.AF_INET,k.SOCK_DGRAM);s.setsockopt(k.SOL_SOCKET,k.SO_BROADCAST,1);s.sendto(b"\xff"*6+m*16,("192.168.x.x",9))'
   ```
   (put the PC's wired MAC and your subnet's broadcast address in.)
   If that does not wake it either, the problem is the PC/BIOS/NIC, not the ESP8266.
5. **Do not trust a boot-time `Wake-on` / wakeup-flag reading.** On the test PC, the NIC's wakeup flag read `disabled` right after a boot (the driver or NetworkManager re-initialises it after the unit ran) while the PC still woke from power-off, because the unit's `ExecStop` re-arms it at shutdown. Test with a real wake, not with `ethtool` at boot. A shutdown that skips systemd (power loss, forced hold-power) leaves the NIC unarmed.
6. **The port LED is not a reliable indicator.** On the test PC, the lights were dark while powered off and WoL still worked.
7. `PC_MAC` must be the **wired NIC's** MAC (`ip -br link`), not WiFi. The serial log prints
   `ERROR: PC_MAC / PC_IP in secrets.h are invalid` if it cannot parse it.

### The PC is up but shows "offline" (or `pc.online` never turns true)
The ESP8266 decides by **ICMP ping** of `PC_IP`.
- **Tailscale exit node:** if the PC uses one without LAN access, its replies to LAN hosts are routed into the tunnel and lost.
  `sudo tailscale set --exit-node-allow-lan-access=true`. (Symptom: the PC pings fine from the internet side, not from the LAN.)
- Wrong `PC_IP`, or the PC firewall drops ICMP echo. Test from another LAN host: `ping <PC_IP>`.
- DHCP changed the PC's address: give it a reservation.
- A TCP check would not work either on hosts whose firewall only allows SSH from Tailscale; that is why ping is used.

---

## Shutdown

Telegram or the Worker log tells you which case:

| Message / state | Meaning | Fix |
|---|---|---|
| `Refused: N login session(s) active` | espoff counted N sessions (desktop or SSH) | Check `loginctl list-sessions`. Close them, or use `/off force` if you accept that whatever is running will be killed. A stale session can be removed with `sudo loginctl terminate-session <id>`. Tools that keep a persistent remote server (editors, remote agents) hold sessions open. |
| `The PC did not answer` (`noreply`) | The UDP command reached nobody | (1) `systemctl status espoff` and `ss -ulnp \| grep 40010` on the PC. (2) Firewall: `sudo ufw status` must allow UDP 40010 **from the ESP8266's IP**. (3) `ALLOW_FROM` in `espoff.conf` must equal the ESP8266's current IP (use a DHCP reservation). (4) `ESPOFF_SECRET` (firmware) must equal `SECRET` (espoff.conf). (5) The PC IP(s) in `PC_IP` / `PC_ALT_IP` are right. `journalctl -u espoff` prints `bad signature` / `clock skew` / nothing at all (= packets never arrive). |
| `ESP8266 clock is not synced yet` (`timesync`) | No NTP time yet, needed for the replay window | Wait a minute after boot; check the ESP8266 can reach `pool.ntp.org` (UDP 123). |
| `accepted the shutdown but could not power off` (`failed`) | polkit refused | `sudo -u espoff sh -c 'pkcheck --action-id org.freedesktop.login1.power-off --process $$'` must exit 0. Re-run `espoff/install.sh`; check `/etc/polkit-1/rules.d/50-espoff.rules` exists. |
| `Shutdown aborted: N login session(s) appeared` | Someone logged in during the 60 s | Working as designed. |
| `ESP8266 relay is not connected` | `esp.alive` is false | See the wake section above. |
| Scheduled, but the PC stayed on | Cancelled, or an inhibitor blocked poweroff | `journalctl -u espoff` and `systemd-inhibit --list` on the PC. |

`espoff` self-test without powering off: `sudo bash ~/espoff/install.sh` ends with `polkit: ... OK` / `loginctl: ... OK`.

---

## Worker / Cloudflare

| Symptom | Cause / fix |
|---|---|
| **Deployed new code but nothing changed** (e.g. new fields missing from `/api/status`) | The ESP8266 polls every 5 s, so the Durable Object never idles and keeps running the old code. `POST /api/admin/restart` (Bearer token) after every deploy. |
| `Wrangler requires at least Node.js v22.12.0` | Newest wrangler needs Node 22. Use the pinned `npm ci` (wrangler 4.70.0 supports Node >= 20) or upgrade Node. |
| `wrangler login` says "Timed out waiting for authorization code" | You have a few minutes to click **Allow** after the browser opens. Run it again when you are at the browser. |
| `wrangler whoami`: "Failed to fetch auth token: 400" | Stale token from an earlier session. `npx wrangler login` again. |
| `403`/`401` from `/device/poll` in the log | Secret mismatch (see above) or wrong host. |
| Telegram never answers | `curl "https://api.telegram.org/bot<TOKEN>/getWebhookInfo"`: `url` must be `https://<host>/telegram/webhook` and `last_error_message` empty. Check `TELEGRAM_ALLOWED_IDS` holds **your numeric id** (from @userinfobot), and that you ran `push-secrets.sh` after editing. A wrong `X-Telegram-Bot-Api-Secret-Token` returns 403: re-run `scripts/set-telegram-webhook.sh`. |
| Web login: "Too many attempts" | 5 wrong passwords lock logins for 5 minutes. |
| Free-tier quota errors | About 2 requests per poll (Worker + Durable Object). Polling every 10 s instead of 5 s (`CF_POLL_MS` in the sketch) halves usage. |

---

## ESP8266 / flashing

| Symptom | Cause / fix |
|---|---|
| No serial device on the Mac/PC | Charge-only USB cable, a hub, or a port that only powers it. macOS: `ioreg -p IOUSB -w0 \| grep -i -E "cp210\|ch34\|uart"`; Linux: `lsusb`. The device normally shows up as `/dev/cu.usbserial-*` (macOS) or `/dev/ttyUSB0` (Linux). The board can be running fine on a charger while the computer sees nothing. |
| `could not open port ... Resource busy` | A serial monitor holds the port. Close it (or `lsof /dev/cu.usbserial-*`). |
| `could not open port ... No such file or directory` | The device re-enumerated or was unplugged: replug and re-check the name. |
| Garbage characters at boot | Normal: the boot ROM prints at 74880 baud before the sketch switches to 115200. |
| Build too big | The image is ~450 KB; boards with 512 KB flash cannot hold it. Choose a 4 MB layout `eesz=4M`. |
| Compile error `ESP8266Ping.h: No such file` | Install **ESP8266Ping** from GitHub (it is not in the Library Manager index): see SETUP step 5. |
| Low heap (`/api/health` `heap` under ~8 KB) | TLS needs ~16 KB. Reboot the board; if it keeps dropping, check for repeated failed polls in the serial log. |
| IP changed, shutdown broke | espoff only accepts `ALLOW_FROM`. Reserve a DHCP lease for the ESP8266. |

There is no OTA update: flashing needs USB.

---

## Security checks you can run

```bash
# unauthenticated calls must be rejected
curl -s -o /dev/null -w '%{http_code}\n' https://<host>/api/status                                   # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'X-Nonce: 00112233aabbccdd' -H 'X-Sig: 00' -d x https://<host>/device/poll   # 403
# nothing should be listening on the PC except what you expect
ssh <pc> 'ss -lntu'
```
