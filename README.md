# IPX LAB

Telegram photo editor running on Cloudflare Workers, with Images, Workers AI, and D1 bindings.

## Plans

| Plan | 30-day price | Standard edits/day | Background removals/day | AI Upscale + Watermark Removal/day |
| --- | ---: | ---: | ---: | ---: |
| Free | 0 Stars | 5 | 1 | Not available |
| Plus | 250 Stars | 3000 | 3000 | Not available |
| Ultra | 500 Stars | 3000 | 3000 | 10 combined |
| Administrator | Free, no expiry | Unlimited | Unlimited | Unlimited |

Limits reset at 00:00 UTC. Standard edits include filters. Limits count submitted processing requests, including unsuccessful AI attempts. Old active `premium` records are recognized as Plus, preserving their expiry. Paid plans are one-time 30-day Stars purchases, renewed manually; renewal/upgrade adds 30 days to remaining paid time. The administrator can set or revoke any plan from `/admin`, by Telegram user ID or known username, with a custom day count or no expiry. Admin access stays Ultra with no expiry.

Ultra AI Upscale uses the Cloudflare Images ESRGAN `fit: { mode: "contain", upscale: "generate" }` option, with 2x and 4x choices. The natural-detail pipeline preserves the original aspect ratio and alpha via atop compositing. Native ESRGAN is used on suitable inputs (up to 2000 px per source edge and 8 MP output). Larger photos use a separate, bounded 2x ESRGAN detail pass (1000 px source edge, 768 px retry) blended at 30% with the 70% full-resolution gently sharpened original, avoiding Cloudflare error 9401 and reducing load associated with error 9529. The original is never downsampled for the final base. This hybrid mode is labeled AI-assisted, not full-resolution ESRGAN. Small results use PNG; large opaque JPEG photographs use high-quality JPEG, while other large results use high-quality WebP. Result size is restricted to 19 MB so it can be reprocessed by Images and Telegram getFile. Targets are capped at 24 MP and 8192px; provider or file-size errors trigger one bounded, quota-neutral compact AI retry, with the actual scale displayed. It never silently falls back to interpolation-only output. AI cannot guarantee that generated details exactly match reality.

## Before enabling paid/Ultra tools

The production Worker config enables a one-time automatic webhook registration at its existing HTTPS origin. It derives a separate webhook secret with HMAC-SHA-256 from the encrypted bot token. The first unsigned POST triggers only a rate-limited registration of the unchanged existing Telegram URL (no update processing, no pending update deletion); Telegram retries with the new header. A D1 `webhook_auth_state` table tracks completion without storing the secret. An explicitly configured `TELEGRAM_WEBHOOK_SECRET` overrides this mechanism. To operate manually, remove `TELEGRAM_WEBHOOK_AUTO_ORIGIN` and follow the instructions below.


A public Telegram webhook must be authenticated; otherwise forged updates could create fake subscription events or impersonate admins. Set the same randomly generated secret (32+ URL-safe characters recommended, A-Z/a-z/0-9/_/- only) both in Cloudflare Worker secret `TELEGRAM_WEBHOOK_SECRET` and in Telegram's `setWebhook` `secret_token` parameter. Preserve your existing webhook URL and configured update types, and do not drop pending updates. Cloudflare API deployment token and Telegram webhook secret are **different** credentials. Never commit either one, or the Telegram bot token, into the repository.

For example, after authenticating the Wrangler CLI locally, run `npx wrangler secret put TELEGRAM_WEBHOOK_SECRET` and enter the generated secret privately. To set the Telegram side, use the existing webhook URL and the bot token from your own secure environment (not in chat or source code):

```sh
# Set these variables securely in your shell first: BOT_TOKEN, WEBHOOK_URL, WEBHOOK_SECRET
# WEBHOOK_SECRET must be identical to TELEGRAM_WEBHOOK_SECRET in Cloudflare.
curl --fail --silent --show-error \
  -X POST "https://api.telegram.org/bot${BOT_TOKEN}/setWebhook" \
  --data-urlencode "url=${WEBHOOK_URL}" \
  --data-urlencode "secret_token=${WEBHOOK_SECRET}" \
  --data-urlencode "drop_pending_updates=false"
```

Once the secret is configured, POST requests with a wrong or missing secret header are rejected. Until configured, existing regular tools continue working, but new purchases, Ultra AI processing, and admin plan changes stay locked to avoid unauthenticated access. Successful payment updates received during this time are returned as retryable failures. Verify the webhook on Telegram before opening sales. Keep `TELEGRAM_BOT_TOKEN` and `ADMIN_TELEGRAM_ID` as Worker configuration as before. No destructive DB migration is required: schema initialization creates one additive `plan_payments` receipt table for idempotent purchases.

## Local verification

Use Node.js 24+:

```sh
node --test tests/*.test.mjs
```

The tests exercise the subscription rules on SQLite/D1-compatible statements and use mocked Telegram/Cloudflare services for worker integration. Live provider deployments and image-model quality still require a test on the configured Worker.
