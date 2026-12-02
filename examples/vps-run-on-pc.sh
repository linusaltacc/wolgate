#!/usr/bin/env bash
# Example: run a command on the PC from a VPS. Wakes the PC if it is off, waits until it accepts SSH,
# runs the command, then asks for a shutdown (only if THIS script woke it).
# espoff refuses the shutdown while any login session is open, so a parallel job keeps the PC up.
#
#   WOL_URL=https://wol-gateway.<you>.workers.dev WOL_API_TOKEN=... PC_SSH=user@pc \
#     ./vps-run-on-pc.sh 'cd ~/job && ./run.sh'
#
# PC_SSH should be reachable over Tailscale. It is a starting point, not a supervisor: it does not retry the job or track its result.
set -euo pipefail
: "${WOL_URL:?}" "${WOL_API_TOKEN:?}" "${PC_SSH:?}"
[ $# -ge 1 ] || { echo "usage: $0 '<command to run on the PC>'"; exit 2; }

api() { curl -fsS -m 20 -H "Authorization: Bearer $WOL_API_TOKEN" -H 'content-type: application/json' "$@"; }
pc_online() { api "$WOL_URL/api/status" | python3 -c 'import sys,json; print(json.load(sys.stdin)["pc"]["online"])'; }

WOKE=0
if [ "$(pc_online)" != "True" ]; then
  echo "The PC is off, requesting wake"; api -X POST -d '{}' "$WOL_URL/api/wake"; echo; WOKE=1
  for _ in $(seq 1 60); do [ "$(pc_online)" = "True" ] && break; sleep 5; done
  [ "$(pc_online)" = "True" ] || { echo "The PC did not come online within 5 minutes"; exit 1; }
fi
for _ in $(seq 1 30); do ssh -o BatchMode=yes -o ConnectTimeout=5 "$PC_SSH" true 2>/dev/null && break; sleep 4; done

rc=0
ssh -o BatchMode=yes "$PC_SSH" "$1" || rc=$?
echo "job exit code: $rc"

if [ "$WOKE" = 1 ]; then
  sleep 5   # let our ssh session close so espoff doesn't see it
  echo "requesting shutdown (needs a human approval, or a one-time /allowoff you set beforehand; then the PC powers off in about 60 s unless someone is logged in)"
  api -X POST -d '{}' "$WOL_URL/api/shutdown"; echo
fi
exit "$rc"
