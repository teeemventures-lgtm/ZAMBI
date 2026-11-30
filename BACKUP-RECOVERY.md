# Cocoa Accounts backup and recovery runbook

This is an operator runbook; it does not create backups automatically.

## Before launch

- Confirm whether Point-in-Time Recovery (PITR) is available for the Cloudflare account and SQLite-backed Durable Objects; enable it for both the `Accounts` object and the `ChatRoom` class where supported.
- Create a separate encrypted backup/export process for account and chat data. Keep exports outside the production account and restrict access.
- Build a periodic orphan-object reconciliation process for R2. The app currently reserves quota at upload and releases it on an owner's explicit message deletion; old media removed by the 200-message retention cap needs cleanup and quota reconciliation. Do not use blanket expiry rules that could delete media still referenced by retained messages.
- Maintain an independent R2 copy or replication plan for media that must survive bucket-level loss.
- Record the Worker configuration, Durable Object migrations, R2 bucket name, and secret names (never secret values) in the deployment runbook.

## Routine checks

- Daily: inspect Worker errors, failed requests, R2 upload errors and unexpected quota growth.
- Weekly: verify that the latest independent export and media backup completed.
- Monthly: restore a copy into a non-production environment and verify login, chat membership, history and media access.
- Before schema changes: verify a recent backup and document the rollback procedure.

## Recovery sequence

1. Pause deployments and any data-writing maintenance jobs.
2. Identify the affected Durable Object class/instance and the required recovery timestamp.
3. Use the Cloudflare-supported PITR restore workflow if available; do not assume the restore can be invoked from application code.
4. Restore independent account/chat exports if PITR is unavailable or insufficient.
5. Restore or reconcile the R2 media backup and compare object keys with message references.
6. Reconcile `media_usage` against the restored R2 objects before reopening uploads.
7. Test authentication, accepted chat membership, message history, media access and deletion in staging.
8. Reopen traffic only after validation and record the incident and restore point.

Never test recovery against the production namespace or overwrite production data during a drill.
