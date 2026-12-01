#!/usr/bin/env bash
# Remove espoff.   sudo bash uninstall.sh
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo"; exit 1; }
systemctl disable --now espoff.service 2>/dev/null || true
rm -f /etc/systemd/system/espoff.service /etc/polkit-1/rules.d/50-espoff.rules /etc/espoff.conf
rm -rf /opt/espoff
systemctl daemon-reload
ufw status numbered 2>/dev/null | grep -q "espoff" && echo "Remove the ufw rule labelled 'espoff' with: sudo ufw status numbered; sudo ufw delete <n>"
userdel espoff 2>/dev/null || true
echo "removed"
