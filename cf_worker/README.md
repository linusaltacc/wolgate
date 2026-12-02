# wol-gateway: Cloudflare Worker

Public front door for waking and powering off the PC. One Worker script, one Durable Object (`WolState`), no dependencies at runtime.

| File | Purpose |
|---|---|
| `src/index.js` | Router, auth, web UI (inline HTML), Telegram webhook, signed device poll, and the `WolState` Durable Object |
| `src/mcp.js` | Stateless MCP server (`POST /mcp`): tool definitions, JSON-RPC handling, token/origin checks |
| `wrangler.toml` | Worker name `wol-gateway`, the `STATE` Durable Object binding, SQLite migration `v1` |
| `secrets.json.example` | Names of all secrets (copy via `scripts/gen-secrets.py` at the repo root) |
| `scripts/push-secrets.sh` | Uploads `secrets.json` to the deployed Worker (empty values skipped) |
| `scripts/set-telegram-webhook.sh <base-url>` | Registers the Telegram webhook with the secret token and `allowed_updates=["message"]` |
| `test/` | Node tests: `npm test` (no Cloudflare account needed) |

## Secrets (Worker secrets, set with `wrangler secret`)

| Name | Used for |
|---|---|
| `API_TOKEN` | Bearer token for scripts/VPS |
| `WEB_PASSWORD` | Web UI login |
| `SESSION_SECRET` | Signs the login cookie |
| `DEVICE_SECRET` | HMAC key shared with the ESP8266 |
| `TELEGRAM_WEBHOOK_SECRET` | Checked against `X-Telegram-Bot-Api-Secret-Token` |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_IDS` | Optional. Bot token, and comma-separated numeric user ids allowed to command it |
| `MCP_TOKEN` | Optional. Bearer token for `/mcp`; the endpoint is disabled (404) without it |
| `MCP_TOOLS` | Optional. Enabled MCP tools, comma-separated from `status,wake,shutdown,cancel` (default `status,wake,cancel`) |
| `MCP_ALLOWED_ORIGINS` | Optional. Browser origins allowed to call `/mcp` (default none) |

## Commands
```bash
npm ci                         # installs the pinned wrangler (4.70.0, works on Node >= 20)
npm test                       # Worker + Durable Object logic under plain Node
npx wrangler login             # browser OAuth
npx wrangler deploy
scripts/push-secrets.sh
curl -X POST -H "Authorization: Bearer $API_TOKEN" https://<host>/api/admin/restart   # REQUIRED after deploys that change WolState
npx wrangler tail              # live logs
```

## Notes for changing the code
- **Durable Object restarts:** the ESP8266 keeps the object busy, so it does not pick up new code on deploy. Call `/api/admin/restart`
  (or bump `DO_NAME`; state is transient).
- Timing constants at the top of `index.js`: `ESP_ALIVE_MS` (30 s), `PENDING_TTL_MS` (5 min), `CMD_TTL_MS` (60 s), `SESSION_SECONDS` (30 days).
- The tests run `src/index.js` with the `cloudflare:workers` import stubbed (`test/build-stub.mjs`), so they exercise the real router
  and Durable Object code, including HMAC verification, the shutdown/cancel state machine, login lockout and Telegram sender checks.
- Wire protocol and state model: [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md). Endpoints: [`../docs/API.md`](../docs/API.md).
- `wrangler.toml` has no account id or routes, so the default `workers.dev` address is used.
