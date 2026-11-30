# Cocoa Chat with accounts

One-to-one messaging with email/phone verification, recipient-approved chat requests, protected media uploads and Cloudflare Durable Objects.

## Local development

Requirements: Node.js 20+ and an installed Wrangler-compatible Cloudflare account for deployment.

```bash
npm install
npm run dev
npm test
```

`npm install` generates `package-lock.json`; commit that generated lockfile to GitHub. After it exists in the repository, use `npm ci` for reproducible clean installs. No frontend build command is required. Deploy with `npm run deploy` (or `npx wrangler deploy`).

## Cloudflare setup

1. Create an R2 bucket named `cocoa-accounts-media` (or change `bucket_name` in `wrangler.jsonc`): `npx wrangler r2 bucket create cocoa-accounts-media`.
2. Keep the `MEDIA` R2 binding in `wrangler.jsonc`.
3. Configure the Worker secrets listed below, including `OTP_PEPPER`.
4. Enable Workers Observability in the Cloudflare dashboard; `observability.enabled` is also set in Wrangler configuration.
5. Deploy and run the smoke tests against a staging deployment before production.

Cloudflare settings are account-specific and cannot be provisioned by this repository alone. This source bundle was prepared in an environment without npm registry access, so it does not include a generated `package-lock.json`; run `npm install` once, review and commit the resulting lockfile, then use `npm ci` thereafter.

## Secrets

Set these under Cloudflare Worker > Settings > Variables and Secrets as secrets:

- `BREVO_API_KEY`
- `SENDER_EMAIL`
- `TERMII_API_KEY`
- `TERMII_SENDER_ID`
- `OTP_PEPPER` (a long random secret used to HMAC verification-code hashes)

Optional variables: `TERMII_BASE_URL`, `TERMII_CHANNEL` (default `dnd`), `SMS_PREFIX` (default `+234`).

For local development only, `DEV_LOG_CODES=1` prints verification codes to local logs. Never enable this on a public deployment. Generate a long random `OTP_PEPPER` and set it with `npx wrangler secret put OTP_PEPPER`; keep it secret. Verification is unavailable until it is configured. Never commit real keys, OTPs, session tokens or `.dev.vars`.

## Chat-request behaviour

`POST /api/chat-requests` sends a request. The recipient can review `GET /api/chat-requests/incoming` and accept or decline with `POST /api/chat-requests/accept` or `/decline`. Direct `POST /api/chats` is intentionally disabled. Only an accepted request creates both chat memberships.

## Media and limits

Media uploads use the `MEDIA` R2 binding rather than embedding Base64 files in Durable Object message rows. JPEG images are limited to 2 MB; supported audio formats are limited to 5 MB. Per-user media quota is 50 MB. Initial message limits are 30 text messages/minute, 5 media messages/minute, 10 typing events/10 seconds, 5 media uploads/minute and 30 media uploads/day. Tune these values after observing legitimate use.

The current media quota is reserved at upload time and released when the owner deletes a sent media message. Unsent uploads and media pruned by the 200-message history retention may need cleanup; run periodic orphan-object reconciliation before production; avoid blanket expiry rules that could remove media still referenced by retained messages. Do not treat this first-pass quota counter as a full billing-grade accounting system.

## Tests

`npm test` runs Cloudflare Workers integration smoke tests for protected endpoints. Add authenticated end-to-end tests for OTP, request acceptance/decline, rate limits and media cleanup before a public launch.

## Monitoring, backup and recovery

Workers Observability is enabled in Wrangler configuration. Review invocation logs and errors in the Cloudflare dashboard. Logs must not contain credentials, verification codes, session tokens, message bodies or media.

Before production, confirm SQLite Durable Object Point-in-Time Recovery availability for the account/plan and enable it where available. PITR is a recovery feature, not an independent backup. Maintain a separate encrypted export/backup process for account and chat data, and a separate R2 backup or replication plan for media. Test restoration regularly, including both the `Accounts` singleton and room Durable Objects. Keep source code and schema changes in GitHub; keep secrets in Cloudflare secret storage.

## Security notes and known limitations

- Messages are not end-to-end encrypted. Transport is protected by HTTPS/WSS, but the service can access message contents.
- No block/report workflow is included in this update.
- Media access is authenticated and limited to chat members; media objects are not public.
- Configure R2 lifecycle/cleanup and test backup restoration before public release.
