#!/usr/bin/env bash
# Upload cf_worker/secrets.json to the deployed Worker. Empty values are skipped.
# Run from anywhere:  cf_worker/scripts/push-secrets.sh   (after `npx wrangler deploy`)
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f secrets.json ] || { echo "secrets.json missing: run scripts/gen-secrets.py at the repo root"; exit 1; }
TMP="$(mktemp)"; trap 'rm -f "$TMP"' EXIT; chmod 600 "$TMP"
python3 -c 'import json,sys;d=json.load(open("secrets.json"));json.dump({k:v for k,v in d.items() if str(v).strip()},open(sys.argv[1],"w"))' "$TMP"
npx wrangler secret bulk "$TMP"
