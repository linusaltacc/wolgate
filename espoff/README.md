# espoff: "ESP says off"

A small systemd service on the PC. It listens for a **signed UDP command from the ESP8266**, waits 60 s, re-checks that nobody is
logged in, and powers the PC off. Python 3 standard library only.

## Files
| File | Purpose |
|---|---|
| `espoff.py` | The service |
| `espoff.conf.example` | Config template; the real `espoff.conf` is git-ignored (made by `scripts/gen-secrets.py`) |
| `install.sh` | Idempotent installer (run with sudo on the PC) |
| `uninstall.sh` | Removes the service, rule, user, config |
| `test_espoff.py` | Dry-run tests: `python3 espoff/test_espoff.py` (never powers anything off) |

## Configuration (`/etc/espoff.conf`)
| Key | Default | Meaning |
|---|---|---|
| `SECRET` | (required, >= 24 chars) | HMAC key, equals `ESPOFF_SECRET` in the firmware |
| `PORT` | `40010` | UDP port |
| `ALLOW_FROM` | (required) | comma-separated source IPs accepted (the ESP8266) |
| `DELAY` | `60` | seconds between accepting and powering off |
| `SKEW` | `30` | max clock difference accepted on a packet |
| `DRY_RUN`, `FAKE_SESSIONS` | unset | **testing only**: log instead of powering off; pretend N sessions |

## Install
```bash
scp -r espoff <pc>:
ssh -t <pc> 'sudo bash ~/espoff/install.sh'
```
The installer: creates the unprivileged user `espoff` (no shell, no home); installs `/opt/espoff/espoff.py` and `/etc/espoff.conf`
(`root:espoff 0640`); writes `/etc/polkit-1/rules.d/50-espoff.rules` granting that user **only** `org.freedesktop.login1.power-off`
(and `-multiple-sessions`); installs `espoff.service` with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
`RestrictAddressFamilies=AF_INET AF_UNIX`; adds a **ufw** rule `allow from <ALLOW_FROM> to any port <PORT> proto udp` if ufw is active
(otherwise tells you to open it); starts the service; and runs a self-test (`pkcheck` for the polkit action and `loginctl`) that does not power off.

## Behaviour
- Packets from other IPs, with a bad signature, a malformed layout, or a timestamp more than `SKEW` away are **dropped silently**.
- Each packet id is acted on **once**; repeats get the cached reply (so retries and replays cannot schedule twice).
- **Busy guard:** without `force`, it counts `loginctl` sessions with `Class=user` and state active/online (desktop and SSH). Any →
  `busy:<n>`. The check runs again when the delay ends; if someone logged in, it sends `abort:<n>` to the ESP8266 instead of powering off.
  If the check itself errors, it counts as busy. The login screen (`greeter`) and `manager` sessions do not count.
- `CANC` cancels the pending power-off; an unknown cancel answers `none`.
- Power-off runs `/usr/bin/systemctl poweroff` as the `espoff` user via polkit; failure is reported as `failed`.

## Operate
```bash
systemctl status espoff
journalctl -u espoff -f           # "power-off scheduled in 60s", "refused: N login session(s) active", "aborting power-off", ...
ss -ulnp | grep 40010
sudo bash ~/espoff/uninstall.sh   # remove
```

## Extending "busy"
Only login sessions count. If you also want a running job without a session to block shutdown, extend `Agent.sessions()` in `espoff.py`
(for example return a non-zero count while a lock file exists, or while `systemd-inhibit --list` shows a lock).
Protocol details: [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md#wire-protocols).
