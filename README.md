<div align="right">

**English** | [中文](README_zh-CN.md)

</div>

# rustdesk-for-cloudflare-worker

**Host RustDesk servers (hbbs/hbbr) for free on Cloudflare Workers — no VPS required.**

RustDesk clients have a built-in "Use WebSocket" mode. This project runs the signaling (`/ws/id`) and relay (`/ws/relay`) services on Cloudflare Workers, so you only need a free Cloudflare account and a domain.

Verified with RustDesk client 1.4.9 and 1.5.5 (works with 1.4.3+). Based on [lichon/hbbs-worker](https://github.com/lichon/hbbs-worker).

## Limits

- All connections go through the relay (WebSocket mode has no P2P hole punching)
- Free quota: plenty for light/medium daily use; heavy full-day video streaming ≈ 10 h/day
- Extra latency vs. native hbbr: typically +30–120 ms depending on your ISP path to Cloudflare's edge

## Deploy

### Option 1: One-Click Deploy (Recommended — No CLI or KV needed)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/LimeFinance-org/rustdesk-for-cloudflare-worker)

1. Click **Deploy to Cloudflare** above, sign in to your free Cloudflare account, and deploy the Worker (Cloudflare automatically creates the Durable Objects and enables GitHub auto-deploy).
2. *(Recommended, required in Mainland China)* In Cloudflare Dashboard → **Workers & Pages** → select your Worker → **Settings → Domains & Routes → Add → Custom domain**, and bind your own domain (e.g. `rust.example.com`). The default `*.workers.dev` domain is blocked in Mainland China.
3. Open your domain in a browser to launch the built-in **First-Run Setup Wizard**:
   - A 256-bit random **Key** is generated automatically (click **Refresh** to regenerate, or type your own key).
   - Confirm or enter your **Custom Domain** (with a one-click connectivity check).
   - Click **Save & Lock Setup** — the config is persisted in Durable Object SQLite storage and the setup page permanently locks itself so nobody else can view or modify it. Copy the generated settings (or the one-click RustDesk import string) directly into both RustDesk clients.

### Option 2: CLI Deploy (For Developers)

Prerequisites: a free [Cloudflare account](https://dash.cloudflare.com/sign-up) with your domain hosted in it, and Node.js ≥ 22.19.0.

> ⚠️ The default `workers.dev` domain is blocked in **Mainland China** — bind your own domain.

```bash
npm install
npx wrangler login          # click Allow in the browser
npm run setup               # first run creates config.json and exits
# edit config.json with your domain, key, and optional locationHint
npm run setup               # run again to generate deployment config and upload secrets
npm run deploy              # deploys the generated config without re-uploading secrets
```

The generated `config.json` (gitignored, never committed):

```json
{
	"domain": "rust.example.com",
	"key": "a-random-string-20+chars",
	"locationHint": "apac",
	"relayLocationHint": "auto"
}
```

- `locationHint` defaults to `apac` for the shared `HBBS` signaling Durable Object (`apac-ne` and `apac-se` are also available). An existing `HBBS` Durable Object will not move automatically after changing it.
- `relayLocationHint` defaults to `auto`: each remote session's `HBBR` Durable Object is created automatically at the nearest DO-capable Cloudflare PoP to the connecting peer instead of detouring through a fixed region (especially helpful when ISP Anycast lands in HKG/NRT/SIN/SJC). Set it to a specific region (e.g. `apac-ne`) only if you want to pin relay sessions manually.

Verify (replace the domain; a `101` response means it works):

```powershell
curl.exe -s -o NUL -w "%{http_code}\n" --http1.1 -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" https://rust.example.com/ws/id
```

## Client settings (on both devices)

RustDesk → Settings → Network → unlock advanced settings:

| Field | Value |
|---|---|
| **Use WebSocket** | ✅ enabled |
| ID Server | your domain (no port, no scheme) |
| Relay Server | Leave blank so the controlled device uses the session URL offered by the Worker |
| API Server | `https://your-domain` (https required) |
| Key | the `key` from `config.json` |

The controlled side shows **"Ready"** when registered. Server logs: `npm run tail`.

## Multiple sessions and performance

- Every remote connection gets its own `HBBR` Durable Object instantiated near the connecting peer's edge PoP by default (`RELAY_LOCATION_HINT=auto`), avoiding cross-region backbone detours and keeping session buffers completely isolated.
- The single named `HBBS` Durable Object handles signaling, online checks, and relay setup only. Remote data frames are forwarded synchronously on a zero-allocation hot path inside each per-session `HBBR`.
- `MAX_SESSIONS` limits online device IDs, not active remote sessions. Each `HBBR` session accepts exactly two WebSockets, one from each endpoint.
- The default per-relay send-buffer limit is 4 MiB, balancing interactive latency with high-resolution keyframe and file-transfer headroom on high-BDP links.

If many clients connect at the same time, tune these optional settings after testing (they are regular string settings and can also be set in the Cloudflare Dashboard under Variables):

```bash
# Default 4194304 (4 MiB); lower to 2097152 for tighter memory on high concurrency
npx wrangler secret put MAX_RELAY_BUFFERED_BYTES -c wrangler.local.json

# Only limits sockets that have not completed registration; it does not limit active relays
npx wrangler secret put MAX_PENDING_CONNECTIONS -c wrangler.local.json

# Optional: pin per-session HBBR placement via "relayLocationHint" in config.json (preferred so vars stay in sync;
# if set as a secret instead, delete the secret before switching back to "auto")
npx wrangler secret delete RELAY_LOCATION_HINT -c wrangler.local.json
```

## Security

- All traffic runs over wss (TLS); the Worker only forwards WebSocket frames
- By default, `key` is a shared relay credential (configured via the First-Run Setup Wizard or `RELAY_KEY` secret). The setup page locks permanently after first save, and setting a `RELAY_KEY` secret in Cloudflare Dashboard always overrides it (e.g. to rotate your key later). Existing installations can keep using it without a signing key.
- To sign the registered device identity with an existing RustDesk Ed25519 keypair, use its Base64 public key as `key` on the Worker and both clients. Store the matching private key only as a Worker secret with `npx wrangler secret put KEY_PRIV -c wrangler.local.json`. It accepts a Base64 seed, a Base64 64-byte keypair or PKCS#8. When configured, a mismatched key stops the handshake. Anyone with the public key can satisfy the relay admission check in this mode.
- Max 100 online IDs by default (anti-abuse); adjust with `npx wrangler secret put MAX_SESSIONS`
- Also set a strong password or 2FA on the controlled device

## FAQ

| Symptom | Fix |
|---|---|
| Client never shows "Ready" | API Server must start with `https://`; check the client log shows `wss://` |
| Ready but stuck on a black screen | On RustDesk 1.5.5, clear the Relay Server override and check the logs for `relay offer confirmed` and two `relay socket assigned` events for the same session. |
| Online but disconnects on connect | Both sides' Key must match the `key` in `config.json`; check `npm run tail` for `relay authentication failed` |
| Cannot connect from Mainland China | Bind your own domain (`workers.dev` is blocked); normal Workers cannot guarantee a Mainland China PoP, and default `relayLocationHint: "auto"` places each relay session at your actual ingress edge PoP |
| Everything suddenly fails | Free quota exhausted; resets daily at 00:00 UTC |

## License

[MIT](LICENSE). Protocol-compatible with the [RustDesk](https://github.com/rustdesk/rustdesk) client WebSocket mode.
