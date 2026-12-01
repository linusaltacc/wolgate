#!/usr/bin/env bash
# Usage: scripts/set-telegram-webhook.sh https://wol-gateway.<you>.workers.dev
# Reads TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET from secrets.json.
set -euo pipefail
cd "$(dirname "$0")/.."
BASE="${1:?pass the Worker base URL, e.g. https://wol-gateway.you.workers.dev}"
read -r TOKEN SECRET < <(python3 -c 'import json;d=json.load(open("secrets.json"));print(d["TELEGRAM_BOT_TOKEN"],d["TELEGRAM_WEBHOOK_SECRET"])')
curl -sS "https://api.telegram.org/bot${TOKEN}/setWebhook" \
  --data-urlencode "url=${BASE%/}/telegram/webhook" \
  --data-urlencode "secret_token=${SECRET}" \
  --data-urlencode 'allowed_updates=["message"]' \
  --data-urlencode "drop_pending_updates=true"
echo
