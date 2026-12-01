#!/usr/bin/env bash
# Install espoff on the PC.  Run from this folder:   sudo bash install.sh
# Safe to re-run. It does not power the PC off; the self-test only checks permissions.
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "Run with sudo: sudo bash install.sh"; exit 1; }
HERE="$(cd "$(dirname "$0")" && pwd)"
for f in espoff.py espoff.conf; do [ -f "$HERE/$f" ] || { echo "missing $HERE/$f"; exit 1; }; done
PY="$(command -v python3)" || { echo "python3 is required"; exit 1; }

echo "== user and files"
id espoff >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin espoff
install -d -m 0755 /opt/espoff
install -m 0755 -o root -g root "$HERE/espoff.py" /opt/espoff/espoff.py
install -m 0640 -o root -g espoff "$HERE/espoff.conf" /etc/espoff.conf

echo "== polkit rule (espoff may power off, nothing else)"
install -d -m 0755 /etc/polkit-1/rules.d
cat > /etc/polkit-1/rules.d/50-espoff.rules <<'RULE'
polkit.addRule(function(action, subject) {
  if (subject.user == "espoff" &&
      (action.id == "org.freedesktop.login1.power-off" ||
       action.id == "org.freedesktop.login1.power-off-multiple-sessions")) {
    return polkit.Result.YES;
  }
});
RULE
chmod 0644 /etc/polkit-1/rules.d/50-espoff.rules

echo "== systemd service"
cat > /etc/systemd/system/espoff.service <<UNIT
[Unit]
Description=espoff: remote power-off for the PC (signed LAN command from the ESP8266 relay)
After=network-online.target
Wants=network-online.target

[Service]
User=espoff
Group=espoff
ExecStart=$PY /opt/espoff/espoff.py
Restart=always
RestartSec=3
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_UNIX

[Install]
WantedBy=multi-user.target
UNIT

echo "== firewall"
ESP_IP="$(grep -E '^ALLOW_FROM=' /etc/espoff.conf | cut -d= -f2 | cut -d, -f1 | tr -d ' ')"
PORT="$(grep -E '^PORT=' /etc/espoff.conf | cut -d= -f2 | tr -d ' ')"
if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "Status: active"; then
  ufw allow from "$ESP_IP" to any port "$PORT" proto udp comment 'espoff from ESP8266'
else
  echo "ufw is not active. If you use another firewall, allow udp/$PORT from $ESP_IP."
fi

echo "== start"
systemctl daemon-reload
systemctl enable --now espoff.service
sleep 1
systemctl --no-pager --lines=4 status espoff.service || true
ss -ulnp 2>/dev/null | grep ":$PORT " || echo "WARNING: nothing is listening on udp/$PORT"

echo "== self-test (does NOT power off)"
ok=1
if sudo -u espoff sh -c 'pkcheck --action-id org.freedesktop.login1.power-off --process $$' >/dev/null 2>&1; then
  echo "polkit:     espoff may power off  OK"
else
  echo "polkit:     espoff may NOT power off  FAIL"; ok=0
fi
if sudo -u espoff loginctl list-sessions --no-legend >/dev/null 2>&1; then
  echo "loginctl:   session check works  OK"
else
  echo "loginctl:   session check FAILED (agent will treat the PC as always busy)"; ok=0
fi
[ "$ok" -eq 1 ] && echo "All good." || echo "Some checks failed, see above."
