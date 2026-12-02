#!/usr/bin/env python3
"""Generate matching secrets for all three components from the *.example files.

    python3 scripts/gen-secrets.py            # create the three local secret files
    python3 scripts/gen-secrets.py --force    # overwrite existing ones (breaks pairing with deployed copies!)

Creates (mode 600, all git-ignored):
    cf_worker/secrets.json      Worker secrets
    wol_esp8266/secrets.h       firmware config
    espoff/espoff.conf          espoff config

Secrets that must match across components are generated once and written to both sides:
    DEVICE_SECRET  Worker <-> ESP8266 (signs polls)
    MCP_TOKEN      bearer token for the /mcp endpoint (independent of API_TOKEN)
    ESPOFF secret  ESP8266 <-> espoff (signs shutdown packets; never given to Cloudflare)
No values are printed. You still fill in: WiFi name/password, CF_HOST (after deploying the Worker),
the PC's name/MAC/IP (PC_NAME, PC_MAC, PC_IP), and optionally the Telegram bot token + your numeric Telegram id.
"""
import json
import os
import re
import secrets
import stat
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
force = "--force" in sys.argv

targets = {
    "worker": (ROOT / "cf_worker/secrets.json", ROOT / "cf_worker/secrets.json.example"),
    "fw": (ROOT / "wol_esp8266/secrets.h", ROOT / "wol_esp8266/secrets.h.example"),
    "espoff": (ROOT / "espoff/espoff.conf", ROOT / "espoff/espoff.conf.example"),
}
existing = [str(t.relative_to(ROOT)) for t, _ in targets.values() if t.exists()]
if existing and not force:
    sys.exit("Refusing to overwrite: " + ", ".join(existing) + "\n(use --force only if you will redeploy/reflash/reinstall all three)")

hexs = lambda: secrets.token_hex(24)
alnum = "abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789"
device, espoff_secret = hexs(), hexs()

# Worker
w = json.loads(targets["worker"][1].read_text())
w.update({"API_TOKEN": hexs(), "DEVICE_SECRET": device, "SESSION_SECRET": hexs(),
          "WEB_PASSWORD": "".join(secrets.choice(alnum) for _ in range(20)),
          "TELEGRAM_WEBHOOK_SECRET": hexs(), "TELEGRAM_BOT_TOKEN": "", "TELEGRAM_ALLOWED_IDS": "",
          "MCP_TOKEN": hexs(), "MCP_TOOLS": "status,wake,cancel", "MCP_ALLOWED_ORIGINS": ""})
targets["worker"][0].write_text(json.dumps(w, indent=2) + "\n")

# Firmware
fw = targets["fw"][1].read_text()
def setdef(text, name, value):
    new, n = re.subn(r'(#define %s\s+)"[^"]*"' % name, lambda m: m.group(1) + '"' + value + '"', text)
    assert n == 1, name
    return new
fw = setdef(fw, "API_TOKEN", hexs())            # LAN-only token for http://wol.local/
fw = setdef(fw, "DEVICE_SECRET", device)
fw = setdef(fw, "ESPOFF_SECRET", espoff_secret)
targets["fw"][0].write_text(fw)

# espoff
ec = targets["espoff"][1].read_text()
ec = re.sub(r"^SECRET=.*$", lambda m: "SECRET=" + espoff_secret, ec, flags=re.M)
targets["espoff"][0].write_text(ec)

for path, _ in targets.values():
    os.chmod(path, stat.S_IRUSR | stat.S_IWUSR)
print("Created:")
for path, _ in targets.values():
    print("  ", path.relative_to(ROOT))
print("""
Next:
  1. wol_esp8266/secrets.h   set WIFI_SSID / WIFI_PASS (2.4 GHz) and PC_NAME / PC_MAC / PC_IP.
                             CF_HOST comes after the Worker deploy.
  2. cf_worker/secrets.json  your web UI password is WEB_PASSWORD (change it if you like).
                             Optional Telegram: fill TELEGRAM_BOT_TOKEN and TELEGRAM_ALLOWED_IDS.
  See docs/SETUP.md for the rest.""")
